import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Endpoint, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  decouple,
  disableAccount,
  disableAll,
  hats,
  HatsRefusal,
  LINKS,
  linkTrusted,
  listLinkedAccounts,
  MEMBERS,
  REQUESTS,
  requestLink,
  SESSIONS,
  switchSession,
  unlinkAccount,
  type AuditEntry,
  type HatsAction,
  type HatsEvent,
  type HatsUser,
} from '../src/index.js'
import { asPlugin, hatsOptions, linkWorkSettled } from '../src/state.js'

/**
 * Listing, unlinking, decoupling and disabling linked accounts, the audit hook and the step-up challenge, on MongoDB
 * with transactions and without them. The accounts are made up. Each test named "row:" covers one row of the README's
 * refusal table: it checks the status, the reason and that nothing changed.
 */
const MODES = ['mongo', 'mongo-notx'] as const
type Mode = (typeof MODES)[number]
type U = HatsUser & { id: string; email: string; minor?: boolean; disabled?: boolean; approver?: boolean; controller?: boolean; protected?: boolean; _worn?: string }
type Entry = Omit<AuditEntry, 'req'>
const PW = 'correct-horse-battery'
const CODE = '246810'
const MAX = 3

let mongo: MongoMemoryReplSet
const instances: Payload[] = []
beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1' } })
}, 120_000)
afterAll(async () => {
  for (const p of instances) await p.destroy()
  await mongo?.stop()
})

const boom = () => {
  throw new Error('made-up check failure')
}
/** Truthy answers that aren't `true`, and errors: each must be a no. */
const NOT_TRUE: [string, () => unknown][] = [
  ['1', () => 1],
  ["'yes'", () => 'yes'],
  ['{ ok: true }', () => ({ ok: true })],
  ['a thrown error', boom],
  ['a rejected promise', async () => boom()],
]
/** Answers from `blocked` that aren't null: each must refuse. */
const NOT_NULL: [string, () => unknown][] = [
  ['a reason', () => 'Stop viewing as someone else first.'],
  ["''", () => ''],
  ['false', () => false],
  ['a thrown error', boom],
]
const HATS = [
  { id: 'member', label: 'Member' },
  { id: 'helper', label: 'Helper' },
  { id: 'admin', label: 'Admin', sensitive: true },
]

describe.each(MODES)('accounts on %s', (mode: Mode) => {
  let payload: Payload
  const mail: { to: string; text: string }[] = []
  const events: HatsEvent[] = []
  const actions: HatsAction[] = []
  const audits: Entry[] = []
  const applied: string[] = []
  const challenges: { user: string; hat: string }[] = []
  const verified: string[] = []
  const answers: {
    blocked?: () => unknown
    control?: (u: U) => unknown
    protect?: (u: U) => unknown
    apply?: (u: U, go: () => Promise<unknown>) => unknown
    audit?: (e: Entry) => unknown
    challenge?: () => unknown
  } = {}
  /** Holds every write to the named collections until `need` callers are waiting, so their reads all came first. */
  const gate = { on: false, need: 2, waiting: [] as (() => void)[], collections: [MEMBERS, LINKS] as string[] }
  /** Holds the next new session record until `go` is called, and says when a writer has reached it. */
  const hold: { go?: Promise<void>; reached?: () => void } = {}

  beforeAll(async () => {
    const config = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(`hats-accounts-${mode}`), ensureIndexes: true, ...(mode === 'mongo-notx' ? { transactionOptions: false as const } : {}) }),
      collections: [
        {
          slug: 'users',
          auth: true,
          fields: ['minor', 'disabled', 'approver', 'controller', 'protected'].map((name) => ({ name, type: 'checkbox' as const })),
        },
      ],
      plugins: [
        hats({
          hatsOf: (u) => ((u as U)._worn ? HATS.filter((h) => h.id === (u as U)._worn) : HATS),
          wear: (u, hat) => ({ ...u, _worn: hat }),
          maxLinked: MAX,
          canApproveLinks: ({ user }) => (user as U).approver === true,
          canControlAccounts: ({ user }) => (answers.control ? (answers.control(user as U) as boolean) : (user as U).controller === true),
          canBeLinked: ({ user }) => (user as U).minor !== true,
          disable: {
            apply: async ({ req, account }) => {
              const go = async () => {
                applied.push(String(account.id))
                await req.payload.update({ collection: 'users', id: account.id, data: { disabled: true } as never, req })
              }
              await (answers.apply ? answers.apply(account as U, go) : go())
            },
            isDisabled: (user) => (user as U).disabled === true,
            protect: ({ account }) => (answers.protect ? (answers.protect(account as U) as boolean) : (account as U).protected === true),
          },
          audit: async ({ req: _req, ...entry }) => {
            if (answers.audit) await answers.audit(entry)
            audits.push(entry)
          },
          stepUp: {
            available: () => true,
            verify: ({ code, hat }) => {
              verified.push(hat)
              return code === CODE
            },
            challenge: async ({ user, hat }) => {
              challenges.push({ user: String(user.id), hat })
              if (answers.challenge) await answers.challenge()
            },
          },
          blocked: (_req, info) => {
            actions.push(info.action)
            return answers.blocked ? (answers.blocked() as string | null) : null
          },
          sendEmail: async ({ to, text }) => void mail.push({ to, text }),
          linkAnswerMs: 0,
          onEvent: (e) => void events.push(e),
        }),
      ],
    })
    payload = await getPayload({ config, key: `hats-accounts-${mode}` })
    instances.push(payload)
    const db = payload.db as unknown as Record<string, (args: { collection?: string }) => Promise<unknown>>
    for (const m of ['create', 'updateOne', 'deleteOne', 'deleteMany']) {
      const orig = db[m]!.bind(payload.db)
      db[m] = async (args) => {
        if (m === 'create' && args?.collection === SESSIONS && hold.go) {
          const go = hold.go
          hold.go = undefined
          hold.reached?.()
          await go
        }
        if (gate.on && gate.collections.includes(String(args?.collection))) {
          await new Promise<void>((resolve) => {
            gate.waiting.push(resolve)
            if (gate.waiting.length >= gate.need) {
              gate.on = false
              for (const go of gate.waiting.splice(0)) go()
            }
          })
        }
        return orig(args)
      }
    }
  }, 120_000)

  beforeEach(() => {
    for (const k of Object.keys(answers)) delete (answers as Record<string, unknown>)[k]
    for (const list of [mail, events, actions, audits, applied, challenges, verified]) list.length = 0
    Object.assign(gate, { on: false, need: 2, waiting: [] })
    hold.go = undefined
  })

  let n = 0
  const make = async (extra: Partial<U> = {}) => (await payload.create({ collection: 'users', data: { email: `a-${mode}-${++n}@example.invalid`, password: PW, ...extra } as never })) as unknown as U
  const login = async (u: U) => (await payload.login({ collection: 'users', data: { email: u.email, password: PW } })).token!
  const whoIs = async (token: string) => (await payload.auth({ headers: new Headers({ Authorization: `JWT ${token}` }) })).user as U | null
  const shape = (req: PayloadRequest, path: string, body: unknown, method = 'POST') =>
    Object.assign(req, { headers: new Headers({ 'content-type': 'application/json' }), method, url: `https://site.example/api${path}`, data: body, json: async () => body })
  /** A request as a browser sign-in makes it: the user carries the plugin's session state. */
  async function reqAs(u: U | null, token?: string, path = '/hats/unlink', body: unknown = {}) {
    const user = u ? await whoIs(token ?? (await login(u))) : null
    const req = (await createLocalReq({ user: (user ?? undefined) as never }, payload)) as PayloadRequest
    if (!user) req.user = null
    return shape(req, path, body)
  }
  /** Requests that must be refused before anything else: nobody signed in, a sign-in with no Hats session, and a user of another collection. */
  async function strangers(u: U) {
    const bare = shape((await createLocalReq({ user: { ...u, collection: 'users' } as never }, payload)) as PayloadRequest, '/hats/unlink', {})
    const other = shape((await createLocalReq({ user: { ...u, collection: 'visitors' } as never }, payload)) as PayloadRequest, '/hats/unlink', {})
    return [await reqAs(null), bare, other]
  }
  async function endpoint(method: 'get' | 'post', path: string, u: U | null, body: unknown = {}, query = '') {
    const req = await reqAs(u, undefined, path + query, body)
    req.method = method.toUpperCase()
    try {
      const res = await (payload.config.endpoints as Endpoint[]).find((e) => e.path === path && e.method === method)!.handler(req)
      const text = await res.text()
      return { status: res.status, body: (text.startsWith('{') ? JSON.parse(text) : {}) as Record<string, unknown>, text }
    } catch (e) {
      const err = e as { status?: number; data?: { reason?: string }; message?: string }
      return { status: err.status ?? 500, body: { reason: err.data?.reason ?? null } as Record<string, unknown>, text: String(err.message) }
    }
  }
  /** Switches the session behind `token` and gives back the result with the new session's token. */
  async function switchTo(u: U, token: string, input: { account?: string; hat?: string; code?: string }) {
    const r = await switchSession(await reqAs(u, token, '/hats/switch'), input)
    return { ...r, token: r.ok && r.cookie ? r.cookie.split(';')[0]!.slice('payload-token='.length) : null }
  }
  /** A set written straight into the database, as the plugin itself would, so a test starts from a known state. */
  async function setOf(us: U[], status: string | string[] = 'approved') {
    const req = await createLocalReq({}, payload)
    return asPlugin(req, async () => {
      const set = await payload.create({ collection: LINKS as never, data: { requestedBy: us[0]!.id, label: 'Started by a made-up account' } as never, overrideAccess: true, req })
      for (const [i, u] of us.entries())
        await payload.create({ collection: MEMBERS as never, data: { link: set.id, user: u.id, status: Array.isArray(status) ? status[i] : status, addedBy: us[0]!.id } as never, overrideAccess: true, req })
      return String(set.id)
    })
  }
  const all = async (collection: string) => (await payload.find({ collection: collection as never, limit: 0, depth: 0, overrideAccess: true, showHiddenFields: true, pagination: false })).docs as unknown as Record<string, unknown>[]
  /** Everything a refusal must leave alone: sets, rows, requests, session records, and each account's status and sessions. */
  async function snap() {
    const pick = (docs: Record<string, unknown>[], keys: string[]) => docs.map((d) => Object.fromEntries(keys.map((k) => [k, d[k] ?? null]))).sort((a, b) => String(a.id).localeCompare(String(b.id)))
    return {
      links: pick(await all(LINKS), ['id', 'label']),
      members: pick(await all(MEMBERS), ['id', 'link', 'user', 'status', 'approvedBy']),
      requests: pick(await all(REQUESTS), ['id', 'account', 'holds']),
      sessions: pick(await all(SESSIONS), ['id', 'sid', 'user', 'via', 'hat', 'revokedAt']),
      users: pick(await all('users'), ['id', 'disabled', 'minor']),
      userSessions: (await all('users')).map((u) => `${String(u.id)}:${((u.sessions as unknown[]) ?? []).length}`).sort(),
    }
  }
  const rowsIn = async (set: string) => (await all(MEMBERS)).filter((r) => String(r.link) === set)
  const rowFor = async (u: U) => (await all(MEMBERS)).find((r) => String(r.user) === u.id) ?? null
  const setThere = async (set: string) => (await all(LINKS)).some((l) => String(l.id) === set)
  const isOff = async (u: U) => ((await payload.findByID({ collection: 'users', id: u.id, depth: 0 })) as unknown as U).disabled === true
  /** Live session records for an account: switched into it, or through it. */
  const liveFor = async (u: U) => (await all(SESSIONS)).filter((s) => !s.revokedAt && (String(s.user) === u.id || String(s.via) === u.id))
  const tokenFrom = (text: string) => /token=([\w-]+)/.exec(text)?.[1] ?? ''
  const refusal = (r: { ok: boolean }) => (r.ok ? { ok: true } : { status: (r as unknown as { status: number }).status, reason: (r as unknown as { reason: string }).reason })
  /** An option taken away for one test, as on a host that never set it. */
  async function without<T>(take: (o: Record<string, unknown>) => () => void, run: () => Promise<T>) {
    const back = take(hatsOptions(payload) as unknown as Record<string, unknown>)
    try {
      return await run()
    } finally {
      back()
    }
  }
  const unset = (key: string) => (o: Record<string, unknown>) => {
    const was = o[key]
    o[key] = undefined
    return () => void (o[key] = was)
  }

  it('row: any call without a signed-in account in a Hats session is refused (signIn 401), and nothing changes', async () => {
    const [a, b, ctl] = [await make(), await make(), await make({ controller: true })]
    await setOf([a, b])
    const before = await snap()
    const calls: [string, (req: PayloadRequest) => Promise<{ ok: boolean }>][] = [
      ['listLinkedAccounts', (req) => listLinkedAccounts(req)],
      ['unlinkAccount', (req) => unlinkAccount(req, { account: b.id })],
      ['decouple', (req) => decouple(req, { account: a.id })],
      ['disableAccount', (req) => disableAccount(req, { account: b.id })],
      ['disableAll', (req) => disableAll(req, { account: b.id })],
    ]
    for (const [name, run] of calls)
      for (const who of [a, ctl]) for (const req of await strangers(who)) expect(refusal(await run(req)), name).toEqual({ status: 401, reason: 'signIn' })
    expect((await endpoint('post', '/hats/decouple', null)).status).toBe(401)
    expect(await snap()).toEqual(before)
    expect(applied).toEqual([])
    expect(audits).toEqual([])
  })

  describe('row: any write goes ahead only when blocked answers null (blocked 409)', () => {
    it.each(NOT_NULL)('blocked answering %s refuses an unlink, a decouple, both disables and a controller’s listing, and nothing changes', async (_name, answer) => {
      const [a, b, ctl] = [await make(), await make(), await make({ controller: true })]
      await setOf([a, b])
      const before = await snap()
      answers.blocked = answer
      const no = { status: 409, reason: 'blocked' }
      expect(refusal(await unlinkAccount(await reqAs(a)))).toEqual(no)
      expect(refusal(await unlinkAccount(await reqAs(a), { account: b.id }))).toEqual(no)
      expect(refusal(await decouple(await reqAs(a)))).toEqual(no)
      expect(refusal(await disableAccount(await reqAs(ctl), { account: a.id }))).toEqual(no)
      expect(refusal(await disableAll(await reqAs(ctl), { account: a.id }))).toEqual(no)
      expect(refusal(await disableAll(await reqAs(ctl), { account: a.id, dryRun: true }))).toEqual(no)
      expect(refusal(await listLinkedAccounts(await reqAs(ctl), { of: a.id }))).toEqual(no)
      expect((await endpoint('post', '/hats/decouple', a)).status).toBe(409)
      delete answers.blocked
      expect(await snap()).toEqual({ ...before, userSessions: expect.any(Array), users: before.users })
      expect(await rowsIn(String((await rowFor(a))!.link))).toHaveLength(2)
      expect(applied).toEqual([])
      expect(audits).toEqual([])
    })

    it('blocked is told which action it is asked about', async () => {
      const [a, b, c, ctl] = [await make(), await make(), await make(), await make({ controller: true })]
      await setOf([a, b, c])
      await listLinkedAccounts(await reqAs(ctl), { of: a.id })
      await unlinkAccount(await reqAs(a), { account: c.id })
      await disableAccount(await reqAs(ctl), { account: a.id, dryRun: true })
      await decouple(await reqAs(a))
      expect(actions).toEqual(['list', 'unlink', 'disable', 'decouple'])
    })
  })

  it('row: listLinkedAccounts for yourself is always open, in a blocked session too, and shows you and the approved accounts only', async () => {
    const [a, b, waiting, asked, alone] = [await make(), await make(), await make(), await make(), await make()]
    const set = await setOf([a, b, waiting, asked], ['approved', 'approved', 'confirmed', 'requested'])
    answers.blocked = () => 'Read only.'
    const mine = await listLinkedAccounts(await reqAs(a))
    expect(mine).toEqual({
      ok: true,
      set,
      maxLinked: MAX,
      accounts: [
        { id: a.id, label: a.email, you: true, status: 'approved' },
        { id: b.id, label: b.email, you: false, status: 'approved' },
      ],
    })
    expect(mine.ok && mine.accounts[0]!.you).toBe(true)
    // Naming yourself is the same listing.
    expect(await listLinkedAccounts(await reqAs(a), { of: a.id })).toEqual(mine)
    // An account still waiting sees itself and the approved accounts, never the other waiting ones.
    const theirs = await listLinkedAccounts(await reqAs(waiting))
    expect(theirs.ok && theirs.accounts.map((x) => x.id).sort()).toEqual([a.id, b.id, waiting.id].sort())
    expect(await listLinkedAccounts(await reqAs(alone))).toEqual({ ok: true, set: null, maxLinked: MAX, accounts: [{ id: alone.id, label: alone.email, you: true }] })
    expect(actions).toEqual([])
    const res = await endpoint('get', '/hats/accounts', a)
    expect(res.status).toBe(200)
    expect(res.body).toEqual(JSON.parse(JSON.stringify(mine)))
    expect(JSON.stringify(mine)).not.toContain(waiting.email)
    expect(JSON.stringify(mine)).not.toContain(asked.id)
  })

  describe('row: listLinkedAccounts for another account is for a controller only (notAllowed 403)', () => {
    it('an account that isn’t a controller is refused, in the same set or outside it, for a real account or none', async () => {
      const [a, b, outsider] = [await make(), await make(), await make({ approver: true })]
      await setOf([a, b])
      const no = { status: 403, reason: 'notAllowed' }
      expect(refusal(await listLinkedAccounts(await reqAs(a), { of: b.id }))).toEqual(no)
      expect(refusal(await listLinkedAccounts(await reqAs(outsider), { of: a.id }))).toEqual(no)
      expect(refusal(await listLinkedAccounts(await reqAs(outsider), { of: 'no-such-account' }))).toEqual(no)
      expect((await endpoint('get', '/hats/accounts', a, {}, `?of=${b.id}`)).status).toBe(403)
    })

    it.each(NOT_TRUE)('canControlAccounts answering %s is a no', async (_name, answer) => {
      const [a, ctl] = [await make(), await make({ controller: true })]
      answers.control = answer
      expect(refusal(await listLinkedAccounts(await reqAs(ctl), { of: a.id }))).toEqual({ status: 403, reason: 'notAllowed' })
    })

    it('without canControlAccounts nobody is a controller', async () => {
      const [a, ctl] = [await make(), await make({ controller: true })]
      await without(unset('canControlAccounts'), async () => {
        expect(refusal(await listLinkedAccounts(await reqAs(ctl), { of: a.id }))).toEqual({ status: 403, reason: 'notAllowed' })
        expect(refusal(await disableAccount(await reqAs(ctl), { account: a.id }))).toEqual({ status: 403, reason: 'notAllowed' })
      })
    })

    it('a controller sees every row with its status, with an email only for approved accounts, and notFound (404) for no account', async () => {
      const [a, b, waiting, asked, ctl] = [await make(), await make(), await make(), await make(), await make({ controller: true })]
      const set = await setOf([a, b, waiting, asked], ['approved', 'approved', 'confirmed', 'requested'])
      const req = await reqAs(ctl)
      const seen = await listLinkedAccounts(req, { of: waiting.id })
      expect(seen).toMatchObject({ ok: true, set, maxLinked: MAX })
      expect(seen.ok && seen.accounts[0]).toEqual({ id: waiting.id, label: waiting.id, you: false, status: 'confirmed' })
      expect(seen.ok && [...seen.accounts].sort((x, y) => String(x.id).localeCompare(String(y.id)))).toEqual(
        [
          { id: a.id, label: a.email, you: false, status: 'approved' },
          { id: b.id, label: b.email, you: false, status: 'approved' },
          { id: waiting.id, label: waiting.id, you: false, status: 'confirmed' },
          { id: asked.id, label: asked.id, you: false, status: 'requested' },
        ].sort((x, y) => x.id.localeCompare(y.id)),
      )
      for (const of of ['no-such-account', ` ${a.id}`, 7, [a.id]]) expect(refusal(await listLinkedAccounts(await reqAs(ctl), { of: of as never }))).toEqual({ status: 404, reason: 'notFound' })
    })
  })

  it('row: unlinkAccount yourself always works, for an account canBeLinked refuses and a disabled one too, and answers notInSet (404) outside a set', async () => {
    const [a, kid, off, d, alone] = [await make(), await make({ minor: true }), await make({ disabled: true }), await make(), await make()]
    const set = await setOf([a, kid, off])
    const lone = await setOf([d], 'confirmed')
    expect(await unlinkAccount(await reqAs(kid))).toEqual({ ok: true, account: kid.id, signedOut: false })
    expect(await unlinkAccount(await reqAs(off), { account: off.id })).toEqual({ ok: true, account: off.id, signedOut: false })
    // One account left is no link, so the set went with the second leaving.
    expect(await setThere(set)).toBe(false)
    expect(await rowFor(a)).toBeNull()
    // An account not yet approved can leave as well.
    expect((await unlinkAccount(await reqAs(d))).ok).toBe(true)
    expect(await setThere(lone)).toBe(false)
    const before = await snap()
    expect(refusal(await unlinkAccount(await reqAs(alone)))).toEqual({ status: 404, reason: 'notInSet' })
    expect((await endpoint('post', '/hats/unlink', alone)).status).toBe(404)
    expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
    expect(audits.map((e) => [e.action, e.actor, e.account])).toEqual([
      ['unlinked', kid.id, kid.id],
      ['unlinked', off.id, off.id],
      ['unlinked', d.id, d.id],
    ])
    expect(events.filter((e) => e.type === 'unlinked').map((e) => (e as { account: string }).account)).toEqual([kid.id, off.id, d.id])
  })

  describe('row: unlinkAccount another (notAllowed 403; an unconfirmed account answers notInSet)', () => {
    it('an approved account takes another out, and the sessions switched through it end', async () => {
      const [a, b, c] = [await make(), await make(), await make()]
      const set = await setOf([a, b, c])
      const into = await switchTo(c, await login(c), { account: b.id, hat: 'member' })
      expect(into.ok).toBe(true)
      expect(await liveFor(c)).toHaveLength(1)
      expect(await unlinkAccount(await reqAs(a), { account: c.id })).toEqual({ ok: true, account: c.id, signedOut: false })
      expect((await rowsIn(set)).map((r) => String(r.user)).sort()).toEqual([a.id, b.id].sort())
      expect(await liveFor(c)).toHaveLength(0)
      expect(await whoIs(into.token!)).toBeNull()
      expect(audits).toEqual([{ action: 'unlinked', actor: a.id, account: c.id, via: null, hat: null, reason: null }])
    })

    it('an account that is only confirmed can’t take out another while someone is approved, and nothing changes', async () => {
      const [a, b, waiting, asked] = [await make(), await make(), await make(), await make()]
      await setOf([a, b, waiting, asked], ['approved', 'approved', 'confirmed', 'requested'])
      const before = await snap()
      const no = { status: 403, reason: 'notAllowed' }
      expect(refusal(await unlinkAccount(await reqAs(waiting), { account: a.id }))).toEqual(no)
      expect(refusal(await unlinkAccount(await reqAs(asked), { account: b.id }))).toEqual(no)
      expect((await endpoint('post', '/hats/unlink', waiting, { account: a.id })).body.reason).toBe('notAllowed')
      expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
      expect(audits).toEqual([])
    })

    it('while nobody in the set is approved yet, any account in it may take another out', async () => {
      const [a, b] = [await make(), await make()]
      const set = await setOf([a, b], ['requested', 'confirmed'])
      expect((await unlinkAccount(await reqAs(a), { account: b.id })).ok).toBe(true)
      expect(await setThere(set)).toBe(false)
    })

    it('a controller outside the set takes an account out, a waiting one included', async () => {
      const [a, b, asked, ctl] = [await make(), await make(), await make(), await make({ controller: true })]
      const set = await setOf([a, b, asked], ['approved', 'approved', 'requested'])
      expect((await unlinkAccount(await reqAs(ctl), { account: asked.id })).ok).toBe(true)
      expect((await unlinkAccount(await reqAs(ctl), { account: b.id })).ok).toBe(true)
      expect(await setThere(set)).toBe(false)
      expect(refusal(await unlinkAccount(await reqAs(ctl), { account: b.id }))).toEqual({ status: 404, reason: 'notInSet' })
    })

    it('an account outside the set, an unconfirmed one, and an id that isn’t exact all answer notInSet (404), and nothing changes', async () => {
      const [a, b, asked, x, y] = [await make(), await make(), await make(), await make(), await make()]
      await setOf([a, b, asked], ['approved', 'approved', 'requested'])
      await setOf([x, y])
      const before = await snap()
      const no = { status: 404, reason: 'notInSet' }
      for (const account of [x.id, asked.id, 'no-such-account', 'null', ` ${b.id}`, `${b.id} `, 12, [b.id], { id: b.id }])
        expect(refusal(await unlinkAccount(await reqAs(a), { account: account as never })), JSON.stringify(account)).toEqual(no)
      expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
      expect(audits).toEqual([])
    })
  })

  describe('row: decouple (notAllowed 403, notInSet 404)', () => {
    it('an approved account dissolves its set: every session through it ends, the set goes, the accounts stay whole', async () => {
      const [a, b, c, asked] = [await make(), await make(), await make(), await make()]
      const set = await setOf([a, b, c, asked], ['approved', 'approved', 'approved', 'requested'])
      const into = await switchTo(b, await login(b), { account: c.id, hat: 'member' })
      const mine = await switchTo(a, await login(a), { account: b.id, hat: 'member' })
      const r = await decouple(await reqAs(b, mine.token!))
      // The caller sees the accounts it could see: the one still waiting to confirm stays out of the answer.
      expect(r.ok && [...r.unlinked].sort()).toEqual([a.id, b.id, c.id].sort())
      expect(r.ok && r.signedOut).toBe(true)
      expect(await setThere(set)).toBe(false)
      expect(await rowsIn(set)).toEqual([])
      expect((await all(SESSIONS)).filter((s) => !s.revokedAt && s.via)).toEqual([])
      expect(await whoIs(into.token!)).toBeNull()
      expect(await whoIs(mine.token!)).toBeNull()
      for (const u of [a, b, c, asked]) expect(await payload.findByID({ collection: 'users', id: u.id, depth: 0 })).toMatchObject({ email: u.email })
      expect(audits.map((e) => [e.action, e.actor, e.via, e.hat]).sort()).toEqual([a, b, c, asked].map(() => ['decoupled', b.id, a.id, 'member']))
      expect(audits.map((e) => e.account).sort()).toEqual([a.id, b.id, c.id, asked.id].sort())
      expect(events.filter((e) => e.type === 'decoupled')).toHaveLength(1)
      expect(events.find((e) => e.type === 'decoupled')).toMatchObject({ link: set, by: b.id })
    })

    it('an account that isn’t approved is refused (notAllowed), an outsider and an account in no set answer notInSet, and nothing changes', async () => {
      const [a, b, waiting, x, y, alone] = [await make(), await make(), await make(), await make(), await make(), await make()]
      await setOf([a, b, waiting], ['approved', 'approved', 'confirmed'])
      await setOf([x, y])
      const before = await snap()
      expect(refusal(await decouple(await reqAs(waiting)))).toEqual({ status: 403, reason: 'notAllowed' })
      expect(refusal(await decouple(await reqAs(waiting), { account: a.id }))).toEqual({ status: 403, reason: 'notAllowed' })
      for (const account of [x.id, alone.id, 'no-such-account', 'null', ` ${b.id}`, 3, [b.id]])
        expect(refusal(await decouple(await reqAs(a), { account: account as never })), JSON.stringify(account)).toEqual({ status: 404, reason: 'notInSet' })
      expect(refusal(await decouple(await reqAs(alone)))).toEqual({ status: 404, reason: 'notInSet' })
      expect((await endpoint('post', '/hats/decouple', alone)).body.reason).toBe('notInSet')
      expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
      expect(audits).toEqual([])
    })

    it('a controller dissolves another account’s set and sees every account taken out; the endpoint does the same for a person', async () => {
      const [a, b, asked, x, y, ctl] = [await make(), await make(), await make(), await make(), await make(), await make({ controller: true })]
      const set = await setOf([a, b, asked], ['approved', 'approved', 'requested'])
      const other = await setOf([x, y])
      const r = await decouple(await reqAs(ctl), { account: asked.id })
      expect(r.ok && [...r.unlinked].sort()).toEqual([a.id, b.id, asked.id].sort())
      expect(r.ok && r.signedOut).toBe(false)
      expect(await setThere(set)).toBe(false)
      expect(refusal(await decouple(await reqAs(ctl), { account: a.id }))).toEqual({ status: 404, reason: 'notInSet' })
      const res = await endpoint('post', '/hats/decouple', x)
      expect(res.status).toBe(200)
      expect((res.body.unlinked as string[]).sort()).toEqual([x.id, y.id].sort())
      expect(await setThere(other)).toBe(false)
    })
  })

  describe('row: disableAccount and disableAll need canControlAccounts to answer exactly true (notAllowed 403)', () => {
    it('an approver, an approved account in the set and an outsider are all refused, and nothing changes', async () => {
      const [a, b, approver] = [await make(), await make(), await make({ approver: true })]
      await setOf([a, b])
      const before = await snap()
      for (const who of [a, approver])
        for (const run of [disableAccount, disableAll]) {
          expect(refusal(await run(await reqAs(who), { account: b.id }))).toEqual({ status: 403, reason: 'notAllowed' })
          expect(refusal(await run(await reqAs(who), { account: b.id, dryRun: true }))).toEqual({ status: 403, reason: 'notAllowed' })
        }
      expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
      expect(applied).toEqual([])
      expect(audits).toEqual([])
    })

    it.each(NOT_TRUE)('canControlAccounts answering %s is a no, and nothing is disabled', async (_name, answer) => {
      const [a, b, ctl] = [await make(), await make(), await make({ controller: true })]
      await setOf([a, b])
      answers.control = answer
      for (const run of [disableAccount, disableAll]) expect(refusal(await run(await reqAs(ctl), { account: a.id }))).toEqual({ status: 403, reason: 'notAllowed' })
      expect(applied).toEqual([])
      expect(await isOff(a)).toBe(false)
    })

    it('a controller disables one account: apply runs once, its sessions end, the set stays, and the others are left alone', async () => {
      const [a, b, c, ctl] = [await make(), await make(), await make(), await make({ controller: true })]
      const set = await setOf([a, b, c])
      const into = await switchTo(a, await login(a), { account: b.id, hat: 'member' })
      const through = await switchTo(b, await login(b), { account: c.id, hat: 'member' })
      const r = await disableAccount(await reqAs(ctl), { account: b.id, reason: 'made-up reason' })
      expect(r).toEqual({ ok: true, disabled: [b.id], skipped: [], unlinked: [] })
      expect(applied).toEqual([b.id])
      expect(await isOff(b)).toBe(true)
      expect(await isOff(a)).toBe(false)
      expect(await liveFor(b)).toEqual([])
      expect(await whoIs(into.token!)).toBeNull()
      expect(await whoIs(through.token!)).toBeNull()
      expect(await rowsIn(set)).toHaveLength(3)
      expect(audits).toEqual([{ action: 'disabled', actor: ctl.id, account: b.id, via: null, hat: null, reason: 'made-up reason' }])
      expect(events.find((e) => e.type === 'accounts-disabled')).toMatchObject({ accounts: [b.id], by: ctl.id, reason: 'made-up reason' })
      // A second run finds it disabled already and does nothing.
      expect(await disableAccount(await reqAs(ctl), { account: b.id })).toEqual({ ok: true, disabled: [], skipped: [b.id], unlinked: [] })
      expect(applied).toEqual([b.id])
      expect(audits).toHaveLength(1)
    })

    it('disableAll disables every approved account in the set and skips the ones disabled already; decouple also dissolves it', async () => {
      const [a, b, c, ctl] = [await make(), await make({ disabled: true }), await make({ minor: true }), await make({ controller: true })]
      const set = await setOf([a, b, c])
      const r = await disableAll(await reqAs(ctl), { account: a.id, decouple: true })
      expect(r.ok && [...r.disabled].sort()).toEqual([a.id, c.id].sort())
      expect(r.ok && r.skipped).toEqual([b.id])
      expect(r.ok && [...r.unlinked].sort()).toEqual([a.id, b.id, c.id].sort())
      expect([...applied].sort()).toEqual([a.id, c.id].sort())
      for (const u of [a, b, c]) expect(await isOff(u)).toBe(true)
      expect(await setThere(set)).toBe(false)
      expect(await rowsIn(set)).toEqual([])
      expect(audits.filter((e) => e.action === 'disabled').map((e) => e.account).sort()).toEqual([a.id, c.id].sort())
      expect(audits.filter((e) => e.action === 'decoupled').map((e) => e.account).sort()).toEqual([a.id, b.id, c.id].sort())
    })

    it('disableAccount with decouple takes only that account out, and an account in no set is disabled on its own', async () => {
      const [a, b, c, alone, ctl] = [await make(), await make(), await make(), await make(), await make({ controller: true })]
      const set = await setOf([a, b, c])
      expect(await disableAccount(await reqAs(ctl), { account: c.id, decouple: true })).toEqual({ ok: true, disabled: [c.id], skipped: [], unlinked: [c.id] })
      expect((await rowsIn(set)).map((r) => String(r.user)).sort()).toEqual([a.id, b.id].sort())
      expect(await disableAll(await reqAs(ctl), { account: alone.id, decouple: true })).toEqual({ ok: true, disabled: [alone.id], skipped: [], unlinked: [] })
      // Anything but an exact `true` for decouple leaves the set alone.
      expect(await disableAccount(await reqAs(ctl), { account: b.id, decouple: 'yes' as never })).toEqual({ ok: true, disabled: [b.id], skipped: [], unlinked: [] })
      expect(await rowsIn(set)).toHaveLength(2)
    })

    it('dryRun runs every refusal and writes nothing', async () => {
      const [a, b, c, safe, ctl] = [await make(), await make({ disabled: true }), await make(), await make({ protected: true }), await make({ controller: true })]
      await setOf([a, b, c])
      const before = await snap()
      const r = await disableAll(await reqAs(ctl), { account: a.id, decouple: true, dryRun: true })
      expect(r.ok && [...r.disabled].sort()).toEqual([a.id, c.id].sort())
      expect(r.ok && r.skipped).toEqual([b.id])
      expect(r.ok && [...r.unlinked].sort()).toEqual([a.id, b.id, c.id].sort())
      expect(await disableAccount(await reqAs(ctl), { account: c.id, decouple: true, dryRun: true })).toEqual({ ok: true, disabled: [c.id], skipped: [], unlinked: [c.id] })
      // A dryRun value that isn't clear still writes nothing.
      expect((await disableAccount(await reqAs(ctl), { account: c.id, dryRun: 'no' as never })).ok).toBe(true)
      expect(refusal(await disableAccount(await reqAs(ctl), { account: safe.id, dryRun: true }))).toEqual({ status: 403, reason: 'protectedAccount' })
      expect(refusal(await disableAccount(await reqAs(ctl), { account: ctl.id, dryRun: true }))).toEqual({ status: 403, reason: 'cannotDisableSelf' })
      expect(refusal(await disableAccount(await reqAs(ctl), { account: 'no-such-account', dryRun: true }))).toEqual({ status: 404, reason: 'notFound' })
      expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
      expect(applied).toEqual([])
      expect(audits).toEqual([])
      expect(events.filter((e) => e.type === 'accounts-disabled' || e.type === 'decoupled')).toEqual([])
    })

    it('without disable.apply disabling is off (disableOff 403), and an id that is no account answers notFound (404)', async () => {
      const [a, ctl] = [await make(), await make({ controller: true })]
      const o = hatsOptions(payload).disable!
      const apply = o.apply
      o.apply = undefined
      try {
        for (const run of [disableAccount, disableAll]) expect(refusal(await run(await reqAs(ctl), { account: a.id }))).toEqual({ status: 403, reason: 'disableOff' })
      } finally {
        o.apply = apply
      }
      for (const account of ['no-such-account', 'null', ` ${a.id}`, 4, [a.id], undefined])
        expect(refusal(await disableAccount(await reqAs(ctl), { account: account as never })), JSON.stringify(account)).toEqual({ status: 404, reason: 'notFound' })
      expect(await isOff(a)).toBe(false)
    })
  })

  it('row: disabling the acting account, or the account the session signed in with, is refused (cannotDisableSelf 403), and nothing changes', async () => {
    const [a, b, c] = [await make({ controller: true }), await make({ controller: true }), await make()]
    await setOf([a, b, c])
    const into = await switchTo(a, await login(a), { account: b.id, hat: 'member' })
    const before = await snap()
    const no = { status: 403, reason: 'cannotDisableSelf' }
    // Signed in as `a`, acting as `b`: neither can be disabled, alone or as part of the set.
    for (const account of [a.id, b.id]) expect(refusal(await disableAccount(await reqAs(b, into.token!), { account }))).toEqual(no)
    expect(refusal(await disableAll(await reqAs(b, into.token!), { account: c.id }))).toEqual(no)
    expect(refusal(await disableAll(await reqAs(a), { account: c.id, decouple: true }))).toEqual(no)
    expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
    expect(applied).toEqual([])
    expect(await isOff(c)).toBe(false)
    // The other account in the set, on its own, is theirs to disable.
    expect((await disableAccount(await reqAs(b, into.token!), { account: c.id })).ok).toBe(true)
  })

  describe('row: disabling a protected account is refused (protectedAccount 403)', () => {
    it('one protected account among several refuses the whole call, and nothing is written', async () => {
      const [a, b, safe, ctl] = [await make(), await make(), await make({ protected: true }), await make({ controller: true })]
      await setOf([a, b, safe])
      const before = await snap()
      const no = { status: 403, reason: 'protectedAccount' }
      expect(refusal(await disableAll(await reqAs(ctl), { account: a.id }))).toEqual(no)
      expect(refusal(await disableAll(await reqAs(ctl), { account: a.id, decouple: true }))).toEqual(no)
      expect(refusal(await disableAccount(await reqAs(ctl), { account: safe.id }))).toEqual(no)
      expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
      expect(applied).toEqual([])
      expect(audits).toEqual([])
      // An account the host leaves open, a young person's included, can be disabled.
      expect((await disableAccount(await reqAs(ctl), { account: b.id })).ok).toBe(true)
    })

    it.each([['true', () => true], ["'no'", () => 'no'], ['nothing', () => undefined], ['a thrown error', boom]] as [string, () => unknown][])('protect answering %s protects the account', async (_name, answer) => {
      const [a, ctl] = [await make(), await make({ controller: true })]
      answers.protect = answer
      expect(refusal(await disableAccount(await reqAs(ctl), { account: a.id }))).toEqual({ status: 403, reason: 'protectedAccount' })
      expect(await isOff(a)).toBe(false)
    })
  })

  it('row: an unapproved invitee in the set is never touched by a disable (skipped, no error)', async () => {
    const [a, b, waiting, asked, ctl] = [await make(), await make(), await make(), await make(), await make({ controller: true })]
    const set = await setOf([a, b, waiting, asked], ['approved', 'approved', 'confirmed', 'requested'])
    const r = await disableAll(await reqAs(ctl), { account: a.id })
    expect(r.ok && [...r.disabled].sort()).toEqual([a.id, b.id].sort())
    expect(r.ok && r.skipped).toEqual([])
    for (const u of [waiting, asked]) expect(await isOff(u)).toBe(false)
    expect([...applied].sort()).toEqual([a.id, b.id].sort())
    expect(await rowsIn(set)).toHaveLength(4)
    expect(audits.map((e) => e.account).sort()).toEqual([a.id, b.id].sort())
    // Naming a waiting account disables that one account, since a link nobody approved isn't a link yet.
    const [x, y] = [await make(), await make()]
    await setOf([x, y], ['approved', 'confirmed'])
    expect(await disableAll(await reqAs(ctl), { account: y.id })).toEqual({ ok: true, disabled: [y.id], skipped: [], unlinked: [] })
    expect(await isOff(x)).toBe(false)
  })

  it('row: any switch into a disabled account is refused (disabled 403), with and without a remembered code, and the session stays as it was', async () => {
    const [a, b, ctl] = [await make(), await make(), await make({ controller: true })]
    await setOf([a, b])
    // A code given for `b` and remembered on the session that then goes back to `a`.
    const up = await switchTo(a, await login(a), { account: b.id, hat: 'admin', code: CODE })
    expect(up.ok).toBe(true)
    const back = await switchTo(b, up.token!, { account: a.id, hat: 'member' })
    expect(back.ok).toBe(true)
    const fresh = await login(a)
    expect((await disableAccount(await reqAs(ctl), { account: b.id })).ok).toBe(true)
    const before = await snap()
    challenges.length = 0
    const no = { status: 403, reason: 'disabled' }
    expect(refusal(await switchTo(a, back.token!, { account: b.id, hat: 'admin' }))).toEqual(no)
    expect(refusal(await switchTo(a, fresh, { account: b.id, hat: 'member' }))).toEqual(no)
    expect(refusal(await switchTo(a, fresh, { account: b.id, hat: 'admin', code: CODE }))).toEqual(no)
    expect(challenges).toEqual([])
    expect(await snap()).toEqual(before)
    expect((await whoIs(back.token!))?.id).toBe(a.id)
    expect(await liveFor(b)).toEqual([])
  })

  describe('row: a host hook that throws never goes ahead (audit auditFailed 500, apply failed 500, blocked 409)', () => {
    it('audit throwing refuses an unlink, a decouple, a disable and a trusted link; with a transaction nothing is left changed, and without one a rerun completes', async () => {
      const [a, b, c, d, e, ctl] = [await make(), await make(), await make(), await make(), await make(), await make({ controller: true })]
      const set = await setOf([a, b, c])
      const before = await snap()
      answers.audit = boom
      const no = { status: 500, reason: 'auditFailed' }
      // The trusted link takes its rows back in both modes.
      const err = await linkTrusted(payload, { accounts: [d.id, e.id], by: null }).catch((x: unknown) => x)
      expect(err).toBeInstanceOf(HatsRefusal)
      expect(err).toMatchObject({ reason: 'auditFailed', status: 500 })
      expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
      expect(events.filter((x) => x.type === 'linked-trusted')).toEqual([])

      expect(refusal(await disableAccount(await reqAs(ctl), { account: c.id }))).toEqual(no)
      expect(refusal(await unlinkAccount(await reqAs(a), { account: c.id }))).toEqual(no)
      if (mode === 'mongo') {
        expect(refusal(await decouple(await reqAs(a)))).toEqual(no)
        expect({ ...(await snap()), userSessions: 0 }).toEqual({ ...before, userSessions: 0 })
        expect(events.filter((x) => ['unlinked', 'decoupled', 'accounts-disabled'].includes(x.type))).toEqual([])
      }
      delete answers.audit
      // Running each again finishes the job, whatever the first run left.
      const again = await disableAccount(await reqAs(ctl), { account: c.id })
      expect(again.ok && [...again.disabled, ...again.skipped]).toEqual([c.id])
      expect(await isOff(c)).toBe(true)
      const gone = await unlinkAccount(await reqAs(a), { account: c.id })
      expect(mode === 'mongo' ? gone.ok : refusal(gone)).toEqual(mode === 'mongo' ? true : { status: 404, reason: 'notInSet' })
      expect(await rowFor(c)).toBeNull()
      expect((await decouple(await reqAs(a))).ok).toBe(true)
      expect(await setThere(set)).toBe(false)
      expect((await linkTrusted(payload, { accounts: [d.id, e.id], by: ctl.id })).ok).toBe(true)
      expect(audits.filter((x) => x.action === 'linked-trusted')).toEqual([d, e].map((u) => ({ action: 'linked-trusted', actor: ctl.id, account: u.id, via: null, hat: null, reason: null })))
    })

    it('apply throwing on the second account answers failed (500); the same call run again ends where one clean run would', async () => {
      const [a, b, c, ctl] = [await make(), await make(), await make(), await make({ controller: true })]
      await setOf([a, b, c])
      const into = await switchTo(a, await login(a), { account: b.id, hat: 'member' })
      let calls = 0
      answers.apply = async (_u, go) => {
        if (++calls === 2) boom()
        await go()
      }
      expect(refusal(await disableAll(await reqAs(ctl), { account: a.id }))).toEqual({ status: 500, reason: 'failed' })
      expect(audits).toEqual([])
      const off = [await isOff(a), await isOff(b), await isOff(c)].filter(Boolean).length
      // With a transaction the first account's change is undone with the rest. Without one it stays, and is skipped next time.
      expect(off).toBe(mode === 'mongo' ? 0 : 1)
      delete answers.apply
      const again = await disableAll(await reqAs(ctl), { account: a.id })
      expect(again.ok && [...again.disabled, ...again.skipped].sort()).toEqual([a.id, b.id, c.id].sort())
      expect(again.ok && again.skipped).toHaveLength(off)
      for (const u of [a, b, c]) {
        expect(await isOff(u)).toBe(true)
        expect(await liveFor(u)).toEqual([])
      }
      expect(await whoIs(into.token!)).toBeNull()
    })

    it('stepUp.challenge throwing refuses the switch (failed 500), and the session stays as it was', async () => {
      const [a, b] = [await make(), await make()]
      await setOf([a, b])
      const token = await login(a)
      const before = await snap()
      answers.challenge = boom
      expect(refusal(await switchTo(a, token, { account: b.id, hat: 'admin' }))).toEqual({ status: 500, reason: 'failed' })
      expect(await snap()).toEqual(before)
      expect((await whoIs(token))?.id).toBe(a.id)
    })
  })

  describe('the step-up challenge', () => {
    it('is called only when a code is needed and none came, and verify is told the hat', async () => {
      const [a, b] = [await make(), await make()]
      await setOf([a, b])
      const token = await login(a)
      // No code needed: an ordinary hat.
      expect((await switchTo(a, token, { hat: 'member' })).ok).toBe(true)
      expect(challenges).toEqual([])
      // A sensitive hat with no code: the challenge, once, for that account and hat.
      expect(refusal(await switchTo(a, token, { account: b.id, hat: 'admin' }))).toEqual({ status: 401, reason: 'needsCode' })
      expect(challenges).toEqual([{ user: b.id, hat: 'admin' }])
      // A wrong code and a good code are both a code given: no new challenge.
      expect(refusal(await switchTo(a, token, { account: b.id, hat: 'admin', code: '000000' }))).toEqual({ status: 403, reason: 'wrongCode' })
      const up = await switchTo(a, token, { account: b.id, hat: 'admin', code: CODE })
      expect(up.ok).toBe(true)
      expect(verified).toEqual(['admin', 'admin'])
      expect(challenges).toHaveLength(1)
      // Already wearing it, and remembered after stepping down and up again: no challenge.
      expect((await switchTo(b, up.token!, { hat: 'admin' })).ok).toBe(true)
      expect((await switchTo(b, up.token!, { hat: 'member' })).ok).toBe(true)
      expect((await switchTo(b, up.token!, { hat: 'admin' })).ok).toBe(true)
      expect(challenges).toHaveLength(1)
      // Remembered per account: the other account's sensitive hat still asks.
      expect(refusal(await switchTo(b, up.token!, { account: a.id, hat: 'admin' }))).toEqual({ status: 401, reason: 'needsCode' })
      expect(challenges).toEqual([
        { user: b.id, hat: 'admin' },
        { user: a.id, hat: 'admin' },
      ])
    })

    it('with rememberPer set, one code covers the set and no second challenge is sent', async () => {
      const [a, b] = [await make(), await make()]
      await setOf([a, b])
      const stepUp = hatsOptions(payload).stepUp!
      stepUp.rememberPer = 'set'
      try {
        const up = await switchTo(a, await login(a), { account: b.id, hat: 'admin', code: CODE })
        expect(up.ok).toBe(true)
        expect((await switchTo(b, up.token!, { account: a.id, hat: 'admin' })).ok).toBe(true)
        expect(challenges).toEqual([])
      } finally {
        stepUp.rememberPer = undefined
      }
    })
  })

  describe('at the same moment', () => {
    it('a confirmation and a decouple, both past their checks before either writes: no row is left in a set that is gone', async () => {
      for (let round = 0; round < 3; round++) {
        const [a, b, c] = [await make({ approver: false }), await make(), await make()]
        const set = await setOf([a, b])
        mail.length = 0
        await requestLink(await reqAs(a, undefined, '/hats/link'), { email: c.email })
        await linkWorkSettled()
        const token = tokenFrom(mail.find((m) => m.to === c.email)!.text)
        expect(token).not.toBe('')
        const confirm = async () => {
          const req = await reqAs(null, undefined, '/hats/confirm', { token })
          return (payload.config.endpoints as Endpoint[]).find((e) => e.path === '/hats/confirm' && e.method === 'post')!.handler(req)
        }
        // Rounds 0 and 1 hold every write until both callers have read. Round 2 is a plain overlap.
        Object.assign(gate, { on: round < 2, need: 2, waiting: [] })
        const [, taken] = await Promise.all([confirm(), decouple(await reqAs(a))])
        gate.on = false
        expect(taken.ok).toBe(true)
        expect(await setThere(set)).toBe(false)
        expect(await rowsIn(set)).toEqual([])
        for (const u of [a, b, c]) expect(await rowFor(u)).toBeNull()
      }
    })

    it('two unlinks of one account, five times over: the row goes once, the rest of the set stays, and a loser answers notInSet', async () => {
      for (let round = 0; round < 5; round++) {
        const [a, b, c] = [await make(), await make(), await make()]
        const set = await setOf([a, b, c])
        events.length = 0
        const [ra, rb] = [await reqAs(a), await reqAs(b)]
        const results = await Promise.all([unlinkAccount(ra, { account: c.id }), unlinkAccount(rb, { account: c.id })])
        const won = results.filter((r) => r.ok).length
        expect(won).toBeGreaterThanOrEqual(1)
        for (const r of results) if (!r.ok) expect(refusal(r)).toEqual({ status: 404, reason: 'notInSet' })
        // With transactions the two writes collide, so exactly one wins.
        if (mode === 'mongo') expect(won).toBe(1)
        expect(await rowFor(c)).toBeNull()
        expect((await rowsIn(set)).map((r) => String(r.user)).sort()).toEqual([a.id, b.id].sort())
        expect(await setThere(set)).toBe(true)
      }
    })

    it('two decouples of one set, five times over: the set dissolves once and nothing is left', async () => {
      for (let round = 0; round < 5; round++) {
        const [a, b, c] = [await make(), await make(), await make()]
        const set = await setOf([a, b, c])
        events.length = 0
        const [ra, rb] = [await reqAs(a), await reqAs(b)]
        const results = await Promise.all([decouple(ra), decouple(rb)])
        const won = results.filter((r) => r.ok).length
        expect(won).toBeGreaterThanOrEqual(1)
        for (const r of results) if (!r.ok) expect(refusal(r)).toEqual({ status: 404, reason: 'notInSet' })
        if (mode === 'mongo') expect(won).toBe(1)
        expect(await setThere(set)).toBe(false)
        expect(await rowsIn(set)).toEqual([])
        for (const u of [a, b, c]) expect(await rowFor(u)).toBeNull()
      }
    })

    it('a disable while the same account is being switched into: no session survives', async () => {
      const [a, b, ctl] = [await make(), await make(), await make({ controller: true })]
      await setOf([a, b])
      const token = await login(a)
      let release = () => {}
      const reached = new Promise<void>((resolve) => (hold.reached = resolve))
      hold.go = new Promise<void>((resolve) => (release = resolve))
      // The switch has passed every check and made the Payload session when it stops, just before its own record.
      const switching = switchTo(a, token, { account: b.id, hat: 'member' })
      await reached
      expect((await disableAccount(await reqAs(ctl), { account: b.id })).ok).toBe(true)
      release()
      const r = await switching
      expect(refusal(r)).toEqual({ status: 403, reason: 'disabled' })
      expect(await liveFor(b)).toEqual([])
      const doc = (await payload.findByID({ collection: 'users', id: b.id, depth: 0, showHiddenFields: true })) as unknown as { sessions?: unknown[] }
      expect(doc.sessions ?? []).toEqual([])
      // The session that asked is still the one it was.
      expect((await whoIs(token))?.id).toBe(a.id)
    })

    it('disableAll while an account is approved into the set: the newcomer is disabled too', async () => {
      const [a, b, late, ctl] = [await make(), await make(), await make(), await make({ controller: true })]
      const set = await setOf([a, b])
      let added = false
      answers.apply = async (_u, go) => {
        // The newcomer is approved into the set after the call read it, and before anything is written.
        if (!added) {
          added = true
          await linkTrusted(payload, { accounts: [a.id, late.id], by: null })
        }
        await go()
      }
      const r = await disableAll(await reqAs(ctl), { account: a.id })
      expect(r.ok && [...r.disabled].sort()).toEqual([a.id, b.id, late.id].sort())
      for (const u of [a, b, late]) expect(await isOff(u)).toBe(true)
      expect(await rowsIn(set)).toHaveLength(3)
      expect(audits.filter((e) => e.action === 'disabled').map((e) => e.account).sort()).toEqual([a.id, b.id, late.id].sort())
    })
  })

  it('the new functions open no door: the collections still refuse outside writes, and disable has no endpoint', async () => {
    const [a, b, ctl] = [await make(), await make(), await make({ controller: true, approver: true })]
    const set = await setOf([a, b])
    const paths = (payload.config.endpoints as Endpoint[]).map((e) => `${e.method} ${e.path}`).filter((p) => p.includes('/hats')).sort()
    expect(paths).toEqual(['get /hats', 'get /hats/accounts', 'get /hats/confirm', 'post /hats/confirm', 'post /hats/decouple', 'post /hats/link', 'post /hats/switch', 'post /hats/unlink'])
    expect(JSON.stringify(paths)).not.toContain('disable')
    const user = await whoIs(await login(ctl))
    const outside = { user: user as never, overrideAccess: false }
    await expect(payload.create({ collection: LINKS as never, data: { label: 'made up' } as never, ...outside })).rejects.toThrow()
    await expect(payload.update({ collection: LINKS as never, id: set, data: { label: 'made up' } as never, ...outside })).rejects.toThrow()
    await expect(payload.delete({ collection: LINKS as never, id: set, ...outside })).rejects.toThrow()
    await expect(payload.create({ collection: MEMBERS as never, data: { link: set, user: ctl.id, status: 'approved' } as never, ...outside })).rejects.toThrow()
    // Server code with overrideAccess is refused a create too: only the plugin's own writes pass.
    await expect(payload.create({ collection: MEMBERS as never, data: { link: set, user: ctl.id, status: 'approved' } as never, overrideAccess: true })).rejects.toThrow()
    expect(await rowsIn(set)).toHaveLength(2)
    expect(await setThere(set)).toBe(true)
  })
})
