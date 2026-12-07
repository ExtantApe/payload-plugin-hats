import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Endpoint, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { approveLink, decouple, getLinkedSet, hats, HatsRefusal, LINKS, linkAccounts, linkTrusted, listLinkedAccounts, MEMBERS, REQUESTS, requestLink, SESSIONS, switchSession, unlinkAccount, type HatsAction, type HatsEvent, type HatsUser } from '../src/index.js'
import { asPlugin, hatsOptions, linkWorkSettled } from '../src/state.js'

/**
 * The shared link check, `linkTrusted`, `canBeLinked` and the `action` given to `blocked`, on MongoDB with
 * transactions and without them. The accounts are made up. Each test named "row:" covers one row of the README's
 * refusal table: it checks the status, the reason and that nothing changed.
 */
const MODES = ['mongo', 'mongo-notx'] as const
type Mode = (typeof MODES)[number]
type U = HatsUser & { id: string; email: string; minor?: boolean; disabled?: boolean; approver?: boolean }
const PW = 'correct-horse-battery'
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

/** Truthy answers that aren't `true`, and errors: each must be a no. */
const NOT_TRUE: [string, () => unknown][] = [
  ['1', () => 1],
  ["'yes'", () => 'yes'],
  ['{ ok: true }', () => ({ ok: true })],
  ['a thrown error', () => {
    throw new Error('made-up check failure')
  }],
  ['a rejected promise', async () => {
    throw new Error('made-up check failure')
  }],
]

describe.each(MODES)('linking on %s', (mode: Mode) => {
  let payload: Payload
  const mail: { to: string; text: string }[] = []
  const events: HatsEvent[] = []
  const actions: HatsAction[] = []
  const answers: { blocked?: (req: PayloadRequest, info?: { action: HatsAction }) => unknown; linkable?: (u: U) => unknown; isDisabled?: (u: U) => unknown; limit?: () => unknown; stepUp?: () => unknown } = {}
  /** Holds every write to the named collections until `need` callers are waiting, so their reads all came first. */
  const gate = { on: false, need: 2, waiting: [] as (() => void)[], collections: [MEMBERS, LINKS] as string[] }

  beforeAll(async () => {
    const config = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(`hats-linking-${mode}`), ensureIndexes: true, ...(mode === 'mongo-notx' ? { transactionOptions: false as const } : {}) }),
      collections: [
        {
          slug: 'users',
          auth: true,
          fields: [
            { name: 'minor', type: 'checkbox' },
            { name: 'disabled', type: 'checkbox' },
            { name: 'approver', type: 'checkbox' },
          ],
        },
      ],
      plugins: [
        hats({
          hatsOf: () => [
            { id: 'member', label: 'Member' },
            { id: 'helper', label: 'Helper' },
          ],
          wear: (u) => ({ ...u }),
          maxLinked: MAX,
          canApproveLinks: ({ user }) => (user as U).approver === true,
          canBeLinked: ({ user }) => (answers.linkable ? (answers.linkable(user as U) as boolean) : (user as U).minor !== true),
          disable: { isDisabled: (user) => (answers.isDisabled ? (answers.isDisabled(user as U) as boolean) : (user as U).disabled === true) },
          blocked: (req, info) => {
            actions.push(info.action)
            return answers.blocked ? (answers.blocked(req, info) as string | null) : null
          },
          limit: () => (answers.limit ? (answers.limit() as boolean) : true),
          // No hat asks for a code unless a test says so.
          stepUpWhen: () => (answers.stepUp ? (answers.stepUp() as boolean) : false),
          sendEmail: async ({ to, text }) => void mail.push({ to, text }),
          linkAnswerMs: 0,
          // (Each request logs that it finished after its answer; with no wait that is expected here.)
          onEvent: (e) => void events.push(e),
        }),
      ],
    })
    payload = await getPayload({ config, key: `hats-linking-${mode}` })
    instances.push(payload)
    const db = payload.db as unknown as Record<string, (args: { collection?: string }) => Promise<unknown>>
    for (const m of ['create', 'updateOne']) {
      const orig = db[m]!.bind(payload.db)
      db[m] = async (args) => {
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
    mail.length = 0
    events.length = 0
    actions.length = 0
    Object.assign(gate, { on: false, need: 2, waiting: [] })
  })

  let n = 0
  const make = async (extra: Partial<U> = {}) => (await payload.create({ collection: 'users', data: { email: `l-${mode}-${++n}@example.invalid`, password: PW, ...extra } as never })) as unknown as U
  const login = async (u: U) => (await payload.login({ collection: 'users', data: { email: u.email, password: PW } })).token!
  const whoIs = async (token: string) => (await payload.auth({ headers: new Headers({ Authorization: `JWT ${token}` }) })).user as U | null
  /** A request as a browser sign-in makes it: the user carries the plugin's session state. */
  async function reqAs(u: U | null, path = '/hats/link', body: unknown = {}, token?: string) {
    const user = u ? await whoIs(token ?? (await login(u))) : null
    const req = (await createLocalReq({ user: (user ?? undefined) as never }, payload)) as PayloadRequest
    if (!user) req.user = null
    Object.assign(req, { headers: new Headers({ 'content-type': 'application/json' }), method: 'POST', url: `https://site.example/api${path}`, data: body, json: async () => body })
    return req
  }
  async function call(path: string, u: U | null, body: unknown = {}, token?: string) {
    const req = await reqAs(u, path, body, token)
    try {
      const res = await (payload.config.endpoints as Endpoint[]).find((e) => e.path === path && e.method === 'post')!.handler(req)
      if (path === '/hats/link') await linkWorkSettled()
      const text = await res.text()
      const cookie = res.headers.getSetCookie().find((c) => c.startsWith('payload-token='))
      return { status: res.status, reason: (text.startsWith('{') ? (JSON.parse(text) as { reason?: string }).reason : null) ?? null, text, token: cookie ? cookie.split(';')[0]!.slice('payload-token='.length) : null }
    } catch (e) {
      const err = e as { status?: number; data?: { reason?: string }; message?: string }
      return { status: err.status ?? 500, reason: err.data?.reason ?? null, text: String(err.message), token: null }
    }
  }
  // GET /hats as the browser holding `token` asks for it.
  async function menuFor(u: U, token: string) {
    const req = await reqAs(u, '/hats', {}, token)
    Object.assign(req, { method: 'GET' })
    try {
      const res = await (payload.config.endpoints as Endpoint[]).find((e) => e.path === '/hats' && e.method === 'get')!.handler(req)
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    } catch (e) {
      const err = e as { status?: number; data?: { reason?: string } }
      return { status: err.status ?? 500, body: { reason: err.data?.reason ?? null } as Record<string, unknown> }
    }
  }
  const ask = async (from: U, email: string) => {
    const r = await requestLink(await reqAs(from), { email })
    await linkWorkSettled()
    return r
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
      users: pick(await all('users'), ['id', 'disabled', 'minor']).map((u, i, list) => ({ ...u, of: list.length })),
      userSessions: (await all('users')).map((u) => `${String(u.id)}:${((u.sessions as unknown[]) ?? []).length}`).sort(),
    }
  }
  const rowsIn = async (set: string) => (await all(MEMBERS)).filter((r) => String(r.link) === set)
  const rowFor = async (u: U) => (await all(MEMBERS)).find((r) => String(r.user) === u.id) ?? null
  const tokenFrom = (text: string) => /token=([\w-]+)/.exec(text)?.[1] ?? ''
  const refusal = async (run: () => Promise<unknown>) => {
    try {
      await run()
    } catch (e) {
      return e
    }
    return null
  }

  // ---- README refusal table, row for row ----

  it('row: any call without a signed-in account in a Hats session is refused (signIn 401), and nothing changes', async () => {
    const a = await make(), b = await make()
    const plain = { ...(await payload.findByID({ collection: 'users', id: a.id, overrideAccess: true })), collection: 'users' } // no session state
    const cases: [string, PayloadRequest][] = [
      ['signed out', await reqAs(null)],
      ['another collection', Object.assign(await reqAs(null), { user: { id: a.id, email: a.email, collection: 'visitors' } })],
      ['no Hats session', Object.assign(await reqAs(null), { user: plain })],
    ]
    const before = await snap()
    for (const [name, req] of cases) {
      const r = await requestLink(req, { email: b.email })
      await linkWorkSettled()
      expect([name, r.ok, r.ok ? 0 : r.status, r.ok ? '' : r.reason]).toEqual([name, false, 401, 'signIn'])
    }
    expect(mail).toEqual([])
    expect(await snap()).toEqual(before)
  })

  describe('row: any write goes ahead only when blocked answers null (blocked 409)', () => {
    const NOT_NULL: [string, () => unknown][] = [
      ['a reason', () => 'Stop viewing as someone else first.'],
      ["''", () => ''],
      ['false', () => false],
      ['a thrown error', () => {
        throw new Error('made-up check failure')
      }],
    ]
    it.each(NOT_NULL)('blocked answering %s refuses a link request, an unlink, a confirmation and a switch, and nothing changes', async (_name, answer) => {
      const a = await make(), b = await make(), c = await make()
      await setOf([a, b])
      await ask(a, c.email) // an open invitation to confirm
      const token = tokenFrom(mail.find((m) => m.to === c.email)!.text)
      expect(token).not.toBe('')
      const linkReq = await reqAs(a), switchReq = await reqAs(a, '/hats/switch'), unlinkToken = await login(a)
      mail.length = 0
      const before = await snap()
      answers.blocked = answer
      const asked = await requestLink(linkReq, { email: c.email })
      await linkWorkSettled()
      expect(asked).toMatchObject({ ok: false, status: 409, reason: 'blocked' })
      expect(await call('/hats/unlink', a, { account: b.id }, unlinkToken)).toMatchObject({ status: 409, reason: 'blocked' })
      const confirmed = await call('/hats/confirm', null, { token })
      expect(confirmed.status).toBe(409)
      expect(await switchSession(switchReq, { account: b.id, hat: 'member' })).toMatchObject({ ok: false, status: 409, reason: 'blocked' })
      expect(mail).toEqual([])
      expect(await snap()).toEqual(before)
      // The token is unused: once the host allows it, the same link still confirms.
      delete answers.blocked
      expect((await call('/hats/confirm', null, { token })).status).toBe(200)
    })

    it('blocked is told which action it is asked about, and a hook that takes only the request still works', async () => {
      const a = await make(), b = await make(), c = await make()
      await setOf([a, b])
      await ask(a, c.email)
      const token = tokenFrom(mail.find((m) => m.to === c.email)!.text)
      await call('/hats/confirm', null, { token })
      await switchSession(await reqAs(a, '/hats/switch'), { hat: 'helper' })
      await call('/hats/unlink', b, {})
      expect(actions).toEqual(['link', 'confirm', 'switch', 'unlink'])
      // A hook written for one argument: it refuses everything, as it did before the second argument existed.
      answers.blocked = (req: PayloadRequest) => (req.user ? 'Not now.' : null)
      expect(await ask(a, c.email)).toMatchObject({ ok: false, status: 409, reason: 'blocked', message: 'Not now.' })
    })
  })

  describe('row: requestLink', () => {
    it('linkingOff (403) when no approver is configured, and nothing changes', async () => {
      const a = await make(), b = await make()
      const req = await reqAs(a)
      const before = await snap()
      const opts = hatsOptions(payload)
      const held = opts.canApproveLinks
      opts.canApproveLinks = undefined
      try {
        expect(await requestLink(req, { email: b.email })).toMatchObject({ ok: false, status: 403, reason: 'linkingOff' })
      } finally {
        opts.canApproveLinks = held
      }
      expect(mail).toEqual([])
      expect(await snap()).toEqual(before)
    })

    it('tooMany (429) when limit refuses, and nothing changes', async () => {
      const a = await make(), b = await make()
      const req = await reqAs(a)
      const before = await snap()
      answers.limit = () => false
      expect(await requestLink(req, { email: b.email })).toMatchObject({ ok: false, status: 429, reason: 'tooMany' })
      expect(mail).toEqual([])
      expect(await snap()).toEqual(before)
    })

    it('setFull (400) when the asker’s set has no seat left, and nothing changes', async () => {
      const us = [await make(), await make(), await make()]
      const d = await make()
      await setOf(us)
      const req = await reqAs(us[0]!)
      const before = await snap()
      expect(await requestLink(req, { email: d.email })).toMatchObject({ ok: false, status: 400, reason: 'setFull' })
      expect(mail).toEqual([])
      expect(await snap()).toEqual(before)
    })

    it('an asker canBeLinked refuses is told notLinkable (403), a disabled asker disabled (403), and nothing changes', async () => {
      const kid = await make({ minor: true }), off = await make({ disabled: true }), b = await make()
      const kidReq = await reqAs(kid), offReq = await reqAs(off)
      const before = await snap()
      expect(await requestLink(kidReq, { email: b.email })).toMatchObject({ ok: false, status: 403, reason: 'notLinkable' })
      expect(await requestLink(offReq, { email: b.email })).toMatchObject({ ok: false, status: 403, reason: 'disabled' })
      await linkWorkSettled()
      expect(mail).toEqual([])
      expect(await snap()).toEqual(before)
    })

    it('an invitee canBeLinked refuses, or a disabled one, answers 202 like an unknown address: same answer, same mail, same records, no invitation', async () => {
      const a = await make(), kid = await make({ minor: true }), off = await make({ disabled: true })
      const seen: unknown[] = []
      for (const email of ['nobody-here@example.invalid', kid.email, off.email]) {
        mail.length = 0
        const before = (await all(REQUESTS)).length
        const r = await ask(a, email)
        const made = (await all(REQUESTS)).slice(before)
        seen.push({ r, mail: mail.map((m) => ({ to: m.to, text: m.text })), requests: made.map((d) => ({ account: d.account ?? null, holds: String(d.holds).split(':')[0] })) })
      }
      expect(seen[0]).toMatchObject({ r: { ok: true, reason: 'linkSent' }, requests: [{ account: null, holds: 'none' }] })
      expect((seen[0] as { mail: unknown[] }).mail).toHaveLength(1) // only the asker's own note
      expect(seen[1]).toEqual(seen[0])
      expect(seen[2]).toEqual(seen[0])
      for (const u of [a, kid, off]) expect(await rowFor(u)).toBeNull()
    })

    it.each(NOT_TRUE)('canBeLinked answering %s for the invitee sends no invitation', async (_name, answer) => {
      const a = await make(), b = await make()
      answers.linkable = (u) => (u.id === b.id ? answer() : true)
      expect(await ask(a, b.email)).toMatchObject({ ok: true })
      expect(mail.filter((m) => m.to === b.email)).toEqual([])
      expect((await all(REQUESTS)).filter((r) => r.account != null)).toEqual([])
    })
  })

  describe('row: linkTrusted', () => {
    it('hands a req back as it was: transactionID is unset again after a success, a refusal and a throw, with or without transactions', async () => {
      const a = await make(), b = await make(), kid = await make({ minor: true }), by = await make()
      const fresh = async () => {
        const req = await reqAs(null)
        delete (req as { transactionID?: unknown }).transactionID
        return req
      }
      const ok = await fresh()
      expect(await linkTrusted(payload, { accounts: [a.id, b.id], by: by.id, req: ok })).toMatchObject({ ok: true })
      expect(ok.transactionID, 'success').toBeUndefined()
      const no = await fresh()
      await expect(linkTrusted(payload, { accounts: [a.id, kid.id], by: by.id, req: no })).rejects.toMatchObject({ reason: 'notLinkable' })
      expect(no.transactionID, 'refusal').toBeUndefined()
      const boom = await fresh()
      const c = await make(), d = await make()
      const db = payload.db as unknown as { create: (...a: unknown[]) => Promise<unknown> }
      const real = db.create
      db.create = async () => {
        throw new Error('made-up write failure')
      }
      try {
        await expect(linkTrusted(payload, { accounts: [c.id, d.id], by: by.id, req: boom })).rejects.toMatchObject({ reason: 'failed' })
      } finally {
        db.create = real
      }
      expect(boom.transactionID, 'throw').toBeUndefined()
      // A req that already carries a transaction keeps exactly what it had.
      const mine = await fresh()
      const e = await make(), f = await make()
      await asPlugin(mine, async () => {
        Object.assign(mine, { transactionID: await payload.db.beginTransaction?.() })
        const had = mine.transactionID
        expect(await linkTrusted(payload, { accounts: [e.id, f.id], by: by.id, req: mine })).toMatchObject({ ok: true })
        expect(mine.transactionID).toBe(had)
        if (had) await payload.db.commitTransaction?.(had as never)
        delete (mine as { transactionID?: unknown }).transactionID
      })
    })

    it('the account changes (unlink, decouple) hand a req back as it was too', async () => {
      const [a, b] = [await make(), await make()]
      await setOf([a, b])
      const req = await reqAs(a)
      delete (req as { transactionID?: unknown }).transactionID
      expect(await unlinkAccount(req, { account: b.id })).toMatchObject({ ok: true })
      expect(req.transactionID, 'unlink').toBeUndefined()
      const [c, d] = [await make(), await make()]
      const linking = await reqAs(null)
      delete (linking as { transactionID?: unknown }).transactionID
      expect(await linkAccounts(linking, { account: c.id, with: d.id })).toMatchObject({ ok: true })
      expect(linking.transactionID, 'linkAccounts').toBeUndefined()
      const lone = await reqAs(a)
      delete (lone as { transactionID?: unknown }).transactionID
      expect(await unlinkAccount(lone, { account: b.id })).toMatchObject({ ok: false })
      expect(lone.transactionID, 'refusal').toBeUndefined()
    })

    it('links vetted accounts as approved, records who vetted them, and tells onEvent', async () => {
      const a = await make(), b = await make(), by = await make()
      const r = await linkTrusted(payload, { accounts: [a.id, b.id], by: by.id })
      expect(r).toEqual({ ok: true, set: expect.any(String), accounts: [a.id, b.id] })
      const rows = await rowsIn(r.set)
      expect(rows.map((x) => [String(x.user), x.status, String(x.approvedBy), String(x.addedBy)]).sort()).toEqual([[a.id, 'approved', by.id, by.id], [b.id, 'approved', by.id, by.id]].sort())
      expect(mail).toEqual([]) // no confirmation emails, on purpose
      expect(events.filter((e) => e.type === 'linked-trusted')).toMatchObject([{ link: r.set, accounts: [a.id, b.id], by: by.id }])
      expect(await getLinkedSet(payload, a.id)).toEqual({ link: r.set, rows: expect.any(Array), members: expect.arrayContaining([a.id, b.id]), approved: expect.arrayContaining([a.id, b.id]) })
      // The linked accounts can switch at once.
      expect(await switchSession(await reqAs(a, '/hats/switch'), { account: b.id, hat: 'member' })).toMatchObject({ ok: true, account: b.id })
    })

    it('adds to the set the accounts already share, and approves rows still waiting there', async () => {
      const a = await make(), b = await make(), c = await make()
      const set = await setOf([a, b], ['approved', 'confirmed'])
      const r = await linkTrusted(payload, { accounts: [a.id, b.id, c.id], by: null })
      expect(r.set).toBe(set)
      expect((await rowsIn(set)).map((x) => x.status)).toEqual(['approved', 'approved', 'approved'])
      expect((await all(LINKS)).filter((l) => String(l.id) === set)).toHaveLength(1)
    })

    const refused: [string, string, number, (u: { a: U; b: U; c: U; kid: U; off: U; full: U[]; other: U }) => (string | number)[]][] = [
      ['setFull', 'a full set', 400, ({ full, c }) => [full[0]!.id, c.id]],
      ['alreadyLinked', 'an account in another set', 409, ({ a, other }) => [a.id, other.id]],
      ['notLinkable', 'an account canBeLinked refuses', 403, ({ a, kid }) => [a.id, kid.id]],
      ['disabled', 'a disabled account', 403, ({ a, off }) => [a.id, off.id]],
      ['sameAccount', 'the same account twice', 400, ({ a }) => [a.id, a.id]],
      ['tooFew', 'one account', 400, ({ a }) => [a.id]],
      ['unknownAccount', 'an id that is no account', 404, ({ a }) => [a.id, '000000000000000000000000']],
      ['unknownAccount', 'an id with spaces around it', 404, ({ a, b }) => [a.id, ` ${b.id} `]],
      ['unknownAccount', 'the text null', 404, ({ a }) => [a.id, 'null']],
    ]
    it.each(refused)('throws %s for %s, and nothing changes', async (reason, _name, status, pick) => {
      const a = await make(), b = await make(), c = await make(), kid = await make({ minor: true }), off = await make({ disabled: true }), other = await make()
      const full = [await make(), await make(), await make()]
      await setOf(full)
      await setOf([other, await make()])
      await setOf([a, b])
      const before = await snap()
      const error = await refusal(() => linkTrusted(payload, { accounts: pick({ a, b, c, kid, off, full, other }), by: null }))
      expect(error).toBeInstanceOf(HatsRefusal)
      expect([(error as HatsRefusal).reason, (error as HatsRefusal).status]).toEqual([reason, status])
      expect(events.filter((e) => e.type === 'linked-trusted')).toEqual([])
      expect(await snap()).toEqual(before)
    })

    it('refuses anything but an array of ids, and a vetter that is no account, and nothing changes', async () => {
      const a = await make(), b = await make()
      const before = await snap()
      for (const accounts of [undefined, null, 'x', { 0: a.id, 1: b.id, length: 2 }, [a.id, { id: b.id }], [a.id, [b.id]], [a.id, 7]])
        expect(await refusal(() => linkTrusted(payload, { accounts: accounts as never, by: null }))).toBeInstanceOf(HatsRefusal)
      for (const by of [undefined, '000000000000000000000000', { id: a.id }, 'null'])
        expect(await refusal(() => linkTrusted(payload, { accounts: [a.id, b.id], by: by as never }))).toMatchObject({ reason: 'unknownAccount' })
      expect(await snap()).toEqual(before)
    })

    it.each(NOT_TRUE)('canBeLinked answering %s refuses a trusted link (notLinkable)', async (_name, answer) => {
      const a = await make(), b = await make()
      answers.linkable = (u) => (u.id === b.id ? answer() : true)
      const before = await snap()
      expect(await refusal(() => linkTrusted(payload, { accounts: [a.id, b.id], by: null }))).toMatchObject({ reason: 'notLinkable', status: 403 })
      expect(await snap()).toEqual(before)
    })

    it.each([['true', () => true], ["'no'", () => 'no'], ['nothing', () => undefined], ['a thrown error', () => {
      throw new Error('made-up status failure')
    }]] as [string, () => unknown][])('isDisabled answering %s refuses a trusted link (disabled): only an exact false is in use', async (_name, answer) => {
      const a = await make(), b = await make()
      answers.isDisabled = (u) => (u.id === b.id ? answer() : false)
      const before = await snap()
      expect(await refusal(() => linkTrusted(payload, { accounts: [a.id, b.id], by: null }))).toMatchObject({ reason: 'disabled', status: 403 })
      expect(await snap()).toEqual(before)
    })

    it('can’t be reached over REST or GraphQL: no endpoint, and the collections still refuse outside writes', async () => {
      const a = await make(), b = await make(), admin = await make({ approver: true })
      const set = await setOf([a, b])
      const paths = (payload.config.endpoints as Endpoint[]).map((e) => `${e.method} ${e.path}`).filter((p) => p.includes('/hats')).sort()
      expect(JSON.stringify(payload.config.endpoints).toLowerCase()).not.toContain('trusted')
      expect(paths).toEqual(['get /hats', 'get /hats/accounts', 'get /hats/confirm', 'post /hats/confirm', 'post /hats/decouple', 'post /hats/link', 'post /hats/switch', 'post /hats/unlink'])
      const c = await make()
      const before = await snap()
      const user = { ...admin, collection: 'users' } as never
      // hat-links: create, update and delete refused to every user, an approver included.
      expect(await refusal(() => payload.create({ collection: LINKS as never, data: { label: 'x' } as never, user, overrideAccess: false }))).toMatchObject({ status: 403 })
      expect(await refusal(() => payload.update({ collection: LINKS as never, id: set, data: { label: 'x' } as never, user, overrideAccess: false }))).toMatchObject({ status: 403 })
      expect(await refusal(() => payload.delete({ collection: LINKS as never, id: set, user, overrideAccess: false }))).toMatchObject({ status: 403 })
      // hat-members: create refused to users by access, and to server code by the collection's own hook.
      const row = { link: set, user: c.id, status: 'approved' } as never
      expect(await refusal(() => payload.create({ collection: MEMBERS as never, data: row, user, overrideAccess: false }))).toMatchObject({ status: 403 })
      expect(await refusal(() => payload.create({ collection: MEMBERS as never, data: row, overrideAccess: true }))).toMatchObject({ status: 403 })
      expect(await snap()).toEqual(before)
      expect(await rowFor(c)).toBeNull()
    })
  })

  it('row: a switch into an account canBeLinked refuses is refused (notAvailable 403), and the session stays as it was', async () => {
    const a = await make(), b = await make()
    await setOf([a, b])
    const token = await login(a)
    const req = await reqAs(a, '/hats/switch', {}, token)
    const before = await snap()
    for (const [, answer] of [['false', () => false] as [string, () => unknown], ...NOT_TRUE]) {
      answers.linkable = (u) => (u.id === b.id ? answer() : true)
      expect(await switchSession(req, { account: b.id, hat: 'member' })).toMatchObject({ ok: false, status: 403, reason: 'notAvailable' })
    }
    expect(await snap()).toEqual(before)
    expect((await whoIs(token))?.id).toBe(a.id)
    // Its own hats are still its own business: only the move into the other account is refused.
    answers.linkable = (u) => u.id !== a.id
    expect(await switchSession(req, { hat: 'helper' })).toMatchObject({ ok: true, account: a.id, hat: 'helper' })
  })

  describe('server code and the switch meet the same check as a person’s request', () => {
    const flag = (u: U, data: Partial<U>) => payload.update({ collection: 'users', id: u.id, data: data as never, overrideAccess: true })

    it.each([['a minor', { minor: true }, 'notLinkable'], ['a disabled account', { disabled: true }, 'disabled']] as const)('linkAccounts refuses %s, joining a new or an existing set, and nothing changes', async (_n, data, reason) => {
      const a = await make(data), b = await make(), c = await make(), d = await make()
      await setOf([c, d])
      const req = await reqAs(null)
      const before = await snap()
      expect(await linkAccounts(req, { account: a.id, with: b.id })).toMatchObject({ ok: false, status: 403, reason })
      expect(await linkAccounts(req, { account: a.id, with: c.id })).toMatchObject({ ok: false, status: 403, reason })
      expect(await snap()).toEqual(before)
    })

    it.each(NOT_TRUE)('linkAccounts with canBeLinked answering %s refuses (notLinkable), and nothing changes', async (_n, answer) => {
      const a = await make(), b = await make()
      answers.linkable = (u) => (u.id === a.id ? answer() : true)
      const req = await reqAs(null)
      const before = await snap()
      expect(await linkAccounts(req, { account: a.id, with: b.id, approve: false })).toMatchObject({ ok: false, status: 403, reason: 'notLinkable' })
      expect(await snap()).toEqual(before)
    })

    it('approveLink and a repeat linkAccounts that approves refuse an account that became a minor or disabled since it confirmed', async () => {
      const a = await make(), b = await make(), admin = await make({ approver: true })
      await setOf([a, b], 'confirmed')
      const req = await reqAs(admin)
      const before = await snap()
      for (const [data, reason] of [[{ minor: true }, 'notLinkable'], [{ disabled: true }, 'disabled']] as const) {
        await flag(b, data)
        expect(await approveLink(req, { account: b.id })).toMatchObject({ ok: false, status: 403, reason })
        expect(await linkAccounts(req, { account: b.id, with: a.id, approve: true })).toMatchObject({ ok: false, status: 403, reason })
        await flag(b, { minor: false, disabled: false })
      }
      expect((await rowFor(b))?.status).toBe('confirmed')
      // The flags were set and put back, so a null became false: everything else must be as it was.
      expect({ ...(await snap()), users: null }).toEqual({ ...before, users: null })
    })

    it.each(NOT_TRUE)('approveLink with canBeLinked answering %s refuses, and the row stays confirmed', async (_n, answer) => {
      const a = await make(), b = await make(), admin = await make({ approver: true })
      await setOf([a, b], 'confirmed')
      answers.linkable = (u) => (u.id === b.id ? answer() : true)
      const req = await reqAs(admin)
      const before = await snap()
      expect(await approveLink(req, { account: b.id })).toMatchObject({ ok: false, status: 403, reason: 'notLinkable' })
      expect(await snap()).toEqual(before)
    })

    it('a switch is refused when the signed-in account, or either account, is a minor or disabled, and the session stays', async () => {
      for (const data of [{ minor: true }, { disabled: true }] as const) {
        for (const side of ['from', 'to'] as const) {
          const a = await make(), b = await make()
          await setOf([a, b])
          const token = await login(a)
          await flag(side === 'from' ? a : b, data)
          const req = await reqAs(a, '/hats/switch', {}, token)
          const before = await snap()
          // A disabled target is named: a disabled account answers `disabled` wherever it is met.
          expect(await switchSession(req, { account: b.id, hat: 'member' })).toMatchObject({ ok: false, status: 403, reason: 'disabled' in data && side === 'to' ? 'disabled' : 'notAvailable' })
          expect(await snap()).toEqual(before)
        }
      }
    })

    it('a switch is refused when the person who first signed in has become a minor or disabled', async () => {
      for (const data of [{ minor: true }, { disabled: true }] as const) {
        const a = await make(), b = await make(), c = await make()
        await setOf([a, b, c])
        const first = await call('/hats/switch', a, { account: b.id, hat: 'member' }, await login(a))
        expect(first.status).toBe(200)
        await flag(a, data)
        const req = await reqAs(b, '/hats/switch', {}, first.token!)
        const before = await snap()
        // A minor first signer is refused (notAvailable). A disabled one has ended the switched session, so it is signIn (401).
        expect(await switchSession(req, { account: c.id, hat: 'member' })).toMatchObject('minor' in data ? { ok: false, status: 403, reason: 'notAvailable' } : { ok: false, status: 401, reason: 'signIn' })
        if ('minor' in data) expect(await snap()).toEqual(before)
      }
    })

    it('a switched session cannot change hats once the person who first signed in is a minor, and a disabled first signer ends the session', async () => {
      for (const data of [{ minor: true }, { disabled: true }] as const) {
        const a = await make(), b = await make()
        await setOf([a, b])
        const first = await call('/hats/switch', a, { account: b.id, hat: 'member' }, await login(a))
        expect(first.status).toBe(200)
        await flag(a, data)
        const req = await reqAs(b, '/hats/switch', {}, first.token!)
        if ('minor' in data) {
          const before = await snap()
          expect(await switchSession(req, { hat: 'member' })).toMatchObject({ ok: false, status: 403, reason: 'notAvailable' })
          expect(await snap()).toEqual(before)
        } else {
          // A disabled first signer: the next request signs the switched session out, and nothing can be done with it.
          const after = await call('/hats/switch', b, { hat: 'member' }, first.token!)
          expect(after.status).toBe(401)
        }
      }
    })

    it('a minor first signer gets nothing from the plugin’s own endpoints in a switched session, except the way back to their own account', async () => {
      const [a, b, c] = [await make(), await make(), await make()]
      await setOf([a, b, c])
      const first = await call('/hats/switch', a, { account: b.id, hat: 'member' }, await login(a))
      expect(first.status).toBe(200)
      await flag(a, { minor: true })
      const req = await reqAs(b, '/hats/switch', {}, first.token!)
      const before = await snap()
      const no = { ok: false, status: 403, reason: 'notAvailable' }
      expect(await requestLink(req, { email: c.email })).toMatchObject(no)
      expect(await listLinkedAccounts(req)).toMatchObject(no)
      expect(await unlinkAccount(req, { account: c.id })).toMatchObject(no)
      expect(await decouple(req)).toMatchObject(no)
      await linkWorkSettled()
      expect(mail).toEqual([])
      expect(await snap()).toEqual(before)
      // Back to the account they signed in with is allowed, so they are never stuck in the other person's session.
      expect(await switchSession(req, { account: a.id, hat: 'member' })).toMatchObject({ ok: true })
    })

    it('the menu offers the way home to a minor first signer, and only that, and the switch it names works', async () => {
      const [a, b] = [await make(), await make()]
      await setOf([a, b])
      const first = await call('/hats/switch', a, { account: b.id, hat: 'member' }, await login(a))
      expect(first.status).toBe(200)
      const before = await menuFor(b, first.token!)
      expect(before.status).toBe(200)
      expect(before.body.home, 'no way home before the flag').toBeUndefined()
      expect(before.body.showSwitch).toBe(true)
      await flag(a, { minor: true })
      const after = await menuFor(b, first.token!)
      expect(after.status).toBe(200)
      expect(after.body).toMatchObject({ signedIn: true, signedInAs: a.id, hats: [], linked: [], set: [], canLink: false, showSwitch: false, home: { account: a.id, label: a.email, hat: 'member' } })
      const home = after.body.home as { account: string; hat: string }
      const back = await call('/hats/switch', b, { account: home.account, hat: home.hat }, first.token!)
      expect(back.status).toBe(200)
      expect((await whoIs(back.token!))?.id).toBe(a.id)
    })

    it('offers no way home when the switch home would ask for a code, and the switch itself still refuses without one', async () => {
      const [a, b] = [await make(), await make()]
      await setOf([a, b])
      const first = await call('/hats/switch', a, { account: b.id, hat: 'member' }, await login(a))
      expect(first.status).toBe(200)
      await flag(a, { minor: true })
      answers.stepUp = () => true
      const before = await snap()
      expect(await menuFor(b, first.token!)).toMatchObject({ status: 403, body: { reason: 'notAvailable' } })
      // The site has no second factor here, so the switch home refuses too; either way nothing changes.
      const back = await call('/hats/switch', b, { account: a.id, hat: 'member' }, first.token!)
      expect(back.status).toBe(403)
      expect(await snap()).toEqual(before)
      // An answer other than an exact false asks too.
      for (const answer of [null, 0, '', 'no', undefined]) {
        answers.stepUp = () => answer
        expect((await menuFor(b, first.token!)).status, String(answer)).toBe(403)
      }
      answers.stepUp = () => false
      expect((await menuFor(b, first.token!)).body.home).toMatchObject({ account: a.id, hat: 'member' })
    })

    it('a minor or disabled first signer approves, reads and deletes nothing in a switched session: approveLink, linkAccounts that approves and the collections all refuse', async () => {
      for (const data of [{ minor: true }, { disabled: true }] as const) {
        const [a, ap, x, y] = [await make(), await make({ approver: true }), await make(), await make()]
        await setOf([a, ap])
        await setOf([x, y], 'confirmed')
        const first = await call('/hats/switch', a, { account: ap.id, hat: 'member' }, await login(a))
        expect(first.status).toBe(200)
        await flag(a, data)
        const req = await reqAs(ap, '/hats/switch', {}, first.token!)
        const before = await snap()
        expect(await approveLink(req, { account: y.id })).toMatchObject({ ok: false, status: 403, reason: 'notApprover' })
        expect(await linkAccounts(req, { account: y.id, with: x.id, approve: true })).toMatchObject({ ok: false, status: 403, reason: 'notApprover' })
        const row = (await rowFor(y))!
        const user = await whoIs(first.token!)
        const error = await refusal(() => payload.update({ collection: MEMBERS as never, id: row.id as string, data: { status: 'approved' } as never, user: user as never, overrideAccess: false }))
        expect(error).toMatchObject({ status: 403 })
        expect((await rowFor(y))?.status).toBe('confirmed')
        // Reading and deleting rows through the collections is refused too, not only approving.
        const asThem = { user: user as never, overrideAccess: false }
        expect(await refusal(() => payload.find({ collection: MEMBERS as never, ...asThem }))).toMatchObject({ status: 403 })
        expect(await refusal(() => payload.find({ collection: LINKS as never, ...asThem }))).toMatchObject({ status: 403 })
        expect(await refusal(() => payload.delete({ collection: MEMBERS as never, id: row.id as string, ...asThem }))).toMatchObject({ status: 403 })
        expect(await refusal(() => payload.delete({ collection: MEMBERS as never, where: { id: { equals: row.id } } as never, ...asThem }))).toMatchObject({ status: 403 })
        expect((await rowFor(y))?.status).toBe('confirmed')
        expect(await snap()).toEqual(before)
      }
    })
  })

  it('row: a host hook that throws never lets a link through (blocked 409, canBeLinked notLinkable, isDisabled disabled)', async () => {
    const a = await make(), b = await make()
    const req = await reqAs(a)
    const boom = () => {
      throw new Error('made-up hook failure')
    }
    const before = await snap()
    answers.blocked = boom
    expect(await requestLink(req, { email: b.email })).toMatchObject({ ok: false, status: 409, reason: 'blocked' })
    delete answers.blocked
    answers.linkable = boom
    expect(await requestLink(req, { email: b.email })).toMatchObject({ ok: false, status: 403, reason: 'notLinkable' })
    delete answers.linkable
    answers.isDisabled = boom
    expect(await requestLink(req, { email: b.email })).toMatchObject({ ok: false, status: 403, reason: 'disabled' })
    await linkWorkSettled()
    expect(mail).toEqual([])
    expect(await snap()).toEqual(before)
  })

  // ---- one check, every path ----

  describe('the same refusal through every way of linking', () => {
    const turns: [string, (u: U) => Partial<U>][] = [
      ['an account canBeLinked refuses', () => ({ minor: true })],
      ['a disabled account', () => ({ disabled: true })],
    ]
    it.each(turns)('%s is refused at confirmation, at the asker’s own confirmation, at approval and by linkTrusted', async (_name, change) => {
      const approver = await make({ approver: true })
      const turn = (u: U) => payload.update({ collection: 'users', id: u.id, data: change(u) as never, overrideAccess: true })
      const back = (u: U) => payload.update({ collection: 'users', id: u.id, data: { minor: false, disabled: false } as never, overrideAccess: true })

      // The invited account turns after the invitation went out: its confirmation is refused.
      const a = await make(), b = await make()
      await ask(a, b.email)
      const invite = tokenFrom(mail.find((m) => m.to === b.email)!.text)
      await turn(b)
      let before = await snap()
      expect((await call('/hats/confirm', null, { token: invite })).status).toBe(400)
      expect((await snap()).members).toEqual(before.members)
      expect(await rowFor(b)).toBeNull()

      // The asker turns between the two confirmations: their own confirmation is refused.
      const c = await make(), d = await make()
      mail.length = 0
      await ask(c, d.email)
      expect((await call('/hats/confirm', null, { token: tokenFrom(mail.find((m) => m.to === d.email)!.text) })).status).toBe(200)
      const own = tokenFrom(mail.filter((m) => m.to === c.email).at(-1)!.text)
      await turn(c)
      before = await snap()
      expect((await call('/hats/confirm', null, { token: own })).status).toBe(400)
      expect(await snap()).toEqual(before)
      expect((await rowFor(c))?.status).toBe('requested')

      // Confirmed on both sides, then one turns: the approval is refused and the row stays confirmed.
      await back(c)
      expect((await call('/hats/confirm', null, { token: own })).status).toBe(200)
      await turn(d)
      const row = (await rowFor(d))!
      before = await snap()
      const error = await refusal(() => payload.update({ collection: MEMBERS as never, id: row.id as string, data: { status: 'approved' } as never, user: { ...approver, collection: 'users' } as never, overrideAccess: false }))
      expect(error).toMatchObject({ status: 403 })
      expect(await snap()).toEqual(before)

      // And linkTrusted, which skips the confirmations and the approver, still refuses it.
      const e = await make(), f = await make()
      await turn(f)
      before = await snap()
      expect(await refusal(() => linkTrusted(payload, { accounts: [e.id, f.id], by: null }))).toBeInstanceOf(HatsRefusal)
      expect(await snap()).toEqual(before)
    })

    it('a full set is refused at the request, at confirmation, at approval and by linkTrusted', async () => {
      const approver = await make({ approver: true })
      // Request: no seat left.
      const full = [await make(), await make(), await make()]
      await setOf(full)
      expect(await ask(full[0]!, (await make()).email)).toMatchObject({ ok: false, reason: 'setFull' })
      // Confirmation: the seat went to someone else after the invitation.
      const a = await make(), b = await make(), c = await make(), d = await make()
      const set = await setOf([a, b])
      await ask(a, c.email)
      const invite = tokenFrom(mail.find((m) => m.to === c.email)!.text)
      await linkTrusted(payload, { accounts: [a.id, d.id], by: null })
      let before = await snap()
      expect((await call('/hats/confirm', null, { token: invite })).status).toBe(400)
      expect((await snap()).members).toEqual(before.members)
      expect(await rowsIn(set)).toHaveLength(MAX)
      // Approval: a set written with one row too many never gets a fourth approved account.
      const us = [await make(), await make(), await make(), await make()]
      await setOf(us, ['approved', 'approved', 'approved', 'confirmed'])
      const row = (await rowFor(us[3]!))!
      before = await snap()
      expect(await refusal(() => payload.update({ collection: MEMBERS as never, id: row.id as string, data: { status: 'approved' } as never, user: { ...approver, collection: 'users' } as never, overrideAccess: false }))).toMatchObject({ status: 400 })
      expect(await snap()).toEqual(before)
      // linkTrusted.
      const late = await make()
      expect(await refusal(() => linkTrusted(payload, { accounts: [a.id, late.id], by: null }))).toMatchObject({ reason: 'setFull', status: 400 })
    })
  })

  // ---- races, with a real overlap ----

  describe('links at the same moment', () => {
    it('two trusted links into the last seat, both past the check before either writes: the set never passes maxLinked', async () => {
      for (let round = 0; round < 3; round++) {
        const a = await make(), b = await make(), c = await make(), d = await make()
        const set = await setOf([a, b])
        Object.assign(gate, { on: true, need: 2, waiting: [] })
        const results = await Promise.allSettled([linkTrusted(payload, { accounts: [a.id, c.id], by: null }), linkTrusted(payload, { accounts: [b.id, d.id], by: null })])
        gate.on = false
        const won = results.filter((r) => r.status === 'fulfilled')
        const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
        expect(won.length).toBeLessThanOrEqual(1)
        for (const l of lost) {
          expect(l.reason).toBeInstanceOf(HatsRefusal)
          expect(['setFull', 'failed']).toContain((l.reason as HatsRefusal).reason)
        }
        const rows = await rowsIn(set)
        expect(rows).toHaveLength(2 + won.length)
        expect(rows.length).toBeLessThanOrEqual(MAX)
        expect(rows.every((r) => r.status === 'approved')).toBe(true)
      }
    })

    it('three trusted links into one seat, started together, five times over: at most one gets it', async () => {
      for (let round = 0; round < 5; round++) {
        const a = await make(), b = await make()
        const others = [await make(), await make(), await make()]
        const set = await setOf([a, b])
        const results = await Promise.allSettled(others.map((o, i) => linkTrusted(payload, { accounts: [i % 2 ? a.id : b.id, o.id], by: null })))
        const won = results.filter((r) => r.status === 'fulfilled').length
        expect(won).toBeLessThanOrEqual(1)
        expect(await rowsIn(set)).toHaveLength(2 + won)
        // An account that lost has no row anywhere, and no second set was made.
        let linked = 0
        for (const o of others) if (await rowFor(o)) linked++
        expect(linked).toBe(won)
      }
    })

    it('one account in two trusted links at once ends up in one set only', async () => {
      for (let round = 0; round < 3; round++) {
        const shared = await make(), x = await make(), y = await make()
        Object.assign(gate, { on: true, need: 2, waiting: [] })
        const results = await Promise.allSettled([linkTrusted(payload, { accounts: [shared.id, x.id], by: null }), linkTrusted(payload, { accounts: [shared.id, y.id], by: null })])
        gate.on = false
        // The second call may find the first one's set and join it, which is what it would do a moment later anyway.
        // What can't happen is the shared account holding a row in each of two sets.
        const won = results.filter((r) => r.status === 'fulfilled').length
        expect(won).toBeGreaterThanOrEqual(1)
        const mine = (await all(MEMBERS)).filter((r) => String(r.user) === shared.id)
        expect(mine).toHaveLength(1)
        expect(await rowsIn(String(mine[0]!.link))).toHaveLength(1 + won)
        // No set is left with fewer than two rows, and no row points at a set that is gone.
        const links = new Set((await all(LINKS)).map((l) => String(l.id)))
        for (const u of [shared, x, y]) {
          const row = await rowFor(u)
          if (row) {
            expect(links.has(String(row.link))).toBe(true)
            expect((await rowsIn(String(row.link))).length).toBeGreaterThanOrEqual(2)
          }
        }
      }
    })

    it('two confirmations into the last seat, both past the check before either writes: the set never passes maxLinked', async () => {
      for (let round = 0; round < 3; round++) {
        const a = await make(), b = await make(), c = await make(), d = await make()
        const set = await setOf([a, b])
        mail.length = 0
        await ask(a, c.email)
        await ask(b, d.email)
        const tc = tokenFrom(mail.find((m) => m.to === c.email)!.text), td = tokenFrom(mail.find((m) => m.to === d.email)!.text)
        const reqs = [await reqAs(null, '/hats/confirm', { token: tc }), await reqAs(null, '/hats/confirm', { token: td })]
        const handler = (payload.config.endpoints as Endpoint[]).find((e) => e.path === '/hats/confirm' && e.method === 'post')!.handler
        Object.assign(gate, { on: true, need: 2, waiting: [], collections: [MEMBERS] })
        const answers2 = await Promise.all(reqs.map((r) => handler(r)))
        Object.assign(gate, { on: false, collections: [MEMBERS, LINKS] })
        const ok = answers2.filter((r) => r.status === 200).length
        expect(ok).toBeLessThanOrEqual(1)
        const rows = await rowsIn(set)
        expect(rows).toHaveLength(2 + ok)
        expect(rows.length).toBeLessThanOrEqual(MAX)
      }
    })
  })
})
