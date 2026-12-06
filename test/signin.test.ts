import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Endpoint, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { accountToSignIn, hats, LINKS, MEMBERS, REQUESTS, SESSIONS, signInAnswer, switchSession, unlinkAccount, type AccountToSignInResult, type HatsAction, type HatsEvent, type HatsUser } from '../src/index.js'
import { asPlugin } from '../src/state.js'

/**
 * `accountToSignIn`, on in-memory MongoDB with made-up accounts. The helper writes nothing, so one database mode is
 * enough. Each test named "row:" covers one row of the README's refusal table: it checks the result, the reason and
 * that nothing changed and nothing was issued.
 */
type U = HatsUser & { id: string; email: string; held?: string; minor?: boolean; disabled?: boolean; _worn?: string }
const PW = 'correct-horse-battery'
const CODE = '246810'
const HATS = [
  { id: 'ghost', label: 'Ghost', hidden: true },
  { id: 'member', label: 'Member' },
  { id: 'helper', label: 'Helper' },
  { id: 'vault', label: 'Vault', hidden: true },
  { id: 'admin', label: 'Admin', sensitive: true },
]
const boom = () => {
  throw new Error('made-up check failure')
}
/** Answers from `blocked` that aren't null: each must refuse. The first is what a host says while masquerading. */
const NOT_NULL: [string, () => unknown][] = [
  ['a reason', () => 'Stop viewing as someone else first.'],
  ["''", () => ''],
  ['false', () => false],
  ['a thrown error', boom],
]

let mongo: MongoMemoryReplSet
let payload: Payload
let other: Payload
const events: HatsEvent[] = []
const actions: HatsAction[] = []
const challenges: string[] = []
const answers: { blocked?: () => unknown; canBeLinked?: () => unknown; onEvent?: () => unknown; hatsOf?: () => unknown } = {}

const build = (name: string) =>
  buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri(name), ensureIndexes: true }),
    collections: [
      {
        slug: 'users',
        auth: { maxLoginAttempts: 5 },
        fields: [
          { name: 'held', type: 'text' },
          { name: 'minor', type: 'checkbox' },
          { name: 'disabled', type: 'checkbox' },
        ],
      },
    ],
    plugins: [
      hats({
        // The hats an account holds are the ones named in its made-up `held` field, narrowest first.
        hatsOf: (u) => {
          answers.hatsOf?.()
          const held = String((u as U).held ?? 'member,helper,admin').split(',').filter(Boolean)
          const own = HATS.filter((h) => held.includes(h.id))
          return (u as U)._worn ? own.filter((h) => h.id === (u as U)._worn) : own
        },
        wear: (u, hat) => ({ ...u, _worn: hat }),
        canApproveLinks: () => false,
        canBeLinked: ({ user }) => (answers.canBeLinked ? (answers.canBeLinked() as boolean) : (user as U).minor !== true),
        disable: { isDisabled: (user) => (user as U).disabled === true },
        stepUp: {
          available: () => true,
          verify: ({ code }) => code === CODE,
          challenge: ({ user }) => void challenges.push(String(user.id)),
        },
        blocked: (_req, info) => {
          actions.push(info.action)
          return answers.blocked ? (answers.blocked() as string | null) : null
        },
        sendEmail: async () => undefined,
        linkAnswerMs: 0,
        onEvent: async (e) => {
          events.push(e)
          if (answers.onEvent) await answers.onEvent()
        },
      }),
    ],
  })

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1' } })
  payload = await getPayload({ config: await build('hats-signin'), key: 'hats-signin' })
  other = await getPayload({ config: await build('hats-signin-other'), key: 'hats-signin-other' })
}, 120_000)
afterAll(async () => {
  await payload?.destroy()
  await other?.destroy()
  await mongo?.stop()
})
beforeEach(() => {
  for (const k of Object.keys(answers)) delete (answers as Record<string, unknown>)[k]
  for (const list of [events, actions, challenges]) list.length = 0
})

let n = 0
const make = async (extra: Partial<U> = {}) => (await payload.create({ collection: 'users', data: { email: `s-${++n}@example.invalid`, password: PW, ...extra } as never })) as unknown as U
const login = async (u: U) => (await payload.login({ collection: 'users', data: { email: u.email, password: PW } })).token!
const whoIs = async (token: string) => (await payload.auth({ headers: new Headers({ Authorization: `JWT ${token}` }) })).user as U | null
const shape = (req: PayloadRequest) => Object.assign(req, { headers: new Headers({ 'content-type': 'application/json' }), method: 'POST', url: 'https://site.example/api/hats/switch' })
/** A request as a browser sign-in makes it: the user carries the plugin's session state. */
async function reqAs(u: U, token?: string) {
  const user = await whoIs(token ?? (await login(u)))
  return shape((await createLocalReq({ user: user as never }, payload)) as PayloadRequest)
}
async function switchTo(u: U, token: string, input: { account?: string; hat?: string; code?: string }) {
  const r = await switchSession(await reqAs(u, token), input)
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
/** Everything the helper must leave alone: sets, rows, requests, session records, and each account with its Payload sessions. */
async function snap() {
  const pick = (docs: Record<string, unknown>[], keys: string[]) => docs.map((d) => Object.fromEntries(keys.map((k) => [k, d[k] ?? null]))).sort((a, b) => String(a.id).localeCompare(String(b.id)))
  return {
    links: pick(await all(LINKS), ['id', 'label', 'updatedAt']),
    members: pick(await all(MEMBERS), ['id', 'link', 'user', 'status', 'approvedBy', 'updatedAt']),
    requests: pick(await all(REQUESTS), ['id', 'account', 'holds']),
    sessions: pick(await all(SESSIONS), ['id', 'sid', 'user', 'via', 'hat', 'steppedUp', 'revokedAt', 'updatedAt']),
    users: pick(await all('users'), ['id', 'held', 'disabled', 'minor', 'lockUntil', 'updatedAt']),
    userSessions: (await all('users')).map((u) => `${String(u.id)}:${((u.sessions as { id: string }[]) ?? []).map((s) => s.id).sort().join(',')}`).sort(),
  }
}
const asked = () => events.filter((e) => e.type === 'sign-in-account')
/** A refusal is exactly `{ ok: false, reason }`: no status, no words, and nothing that could be a session. */
const refused = (r: AccountToSignInResult, reason: string) => expect(r).toStrictEqual({ ok: false, reason })
/** Runs the calls, then checks that every one was refused with `reason`, nothing changed, and no event or challenge went out. */
async function allRefused(reason: string, calls: () => Promise<AccountToSignInResult[]>) {
  const before = await snap()
  events.length = 0
  const results = await calls()
  expect(results.length).toBeGreaterThan(0)
  for (const r of results) refused(r, reason)
  expect(await snap()).toEqual(before)
  expect(asked()).toEqual([])
  expect(challenges).toEqual([])
}

describe('accountToSignIn', () => {
  it('answers for an approved account in the caller’s set with that account’s own narrowest hat, tells onEvent via and hat, and issues nothing', async () => {
    const [a, b] = [await make(), await make()]
    await setOf([a, b])
    const req = await reqAs(a)
    const before = await snap()
    const r = await accountToSignIn(payload, b.id, { req })
    expect(r).toStrictEqual({ ok: true, account: b.id, hat: 'member', via: a.id, needsStepUp: false })
    expect(asked()).toHaveLength(1)
    expect(asked()[0]).toMatchObject({ type: 'sign-in-account', from: a.id, account: b.id, hat: 'member', via: a.id, needsStepUp: false })
    // Nothing is written and no session is made, on a yes as on a no.
    expect(await snap()).toEqual(before)
    expect(actions).toEqual(['signIn'])
  })

  it('from a switched session, via is the account that signed in', async () => {
    const [a, b, c] = [await make(), await make(), await make()]
    await setOf([a, b, c])
    const into = await switchTo(a, await login(a), { account: b.id, hat: 'member' })
    expect(into.ok).toBe(true)
    const r = await accountToSignIn(payload, c.id, { req: await reqAs(b, into.token!) })
    expect(r).toStrictEqual({ ok: true, account: c.id, hat: 'member', via: a.id, needsStepUp: false })
    expect(asked().at(-1)).toMatchObject({ from: b.id, account: c.id, via: a.id, hat: 'member' })
  })

  it('row: a person who first signed in and has since become a minor is refused (notAvailable) and nothing changes, and a disabled one has ended the switched session (signIn)', async () => {
    for (const data of [{ minor: true }, { disabled: true }] as const) {
      const [a, b, c] = [await make(), await make(), await make()]
      await setOf([a, b, c])
      const into = await switchTo(a, await login(a), { account: b.id, hat: 'member' })
      expect(into.ok).toBe(true)
      await payload.update({ collection: 'users', id: a.id, data: data as never, overrideAccess: true })
      const req = await reqAs(b, into.token!)
      const before = await snap()
      // A minor first signer is refused (notAvailable). A disabled one has ended the switched session, so it is signIn.
      expect(await accountToSignIn(payload, c.id, { req })).toMatchObject({ ok: false, reason: 'minor' in data ? 'notAvailable' : 'signIn' })
      if ('minor' in data) expect(await snap()).toEqual(before)
    }
  })

  it('row: without the caller’s own signed-in request it is refused (signIn), and nothing changes', async () => {
    const [a, b] = [await make(), await make()]
    await setOf([a, b])
    const bare = shape((await createLocalReq({ user: { ...a, collection: 'users' } as never }, payload)) as PayloadRequest)
    const visitor = shape((await createLocalReq({ user: { ...a, collection: 'visitors' } as never }, payload)) as PayloadRequest)
    const nobody = shape((await createLocalReq({}, payload)) as PayloadRequest)
    nobody.user = null
    const good = await reqAs(a)
    await allRefused('signIn', async () => [
      await accountToSignIn(payload, b.id),
      await accountToSignIn(payload, b.id, null as never),
      await accountToSignIn(payload, b.id, { req: nobody }),
      await accountToSignIn(payload, b.id, { req: bare }),
      await accountToSignIn(payload, b.id, { req: visitor }),
      // A request that belongs to another Payload says nothing about who is asking this one.
      await accountToSignIn(other, b.id, { req: good }),
    ])
  })

  it('row: an account whose row, or the caller’s own, is not approved is refused (notLinked), and nothing changes', async () => {
    const [a, b, c, d, e] = [await make(), await make(), await make(), await make(), await make()]
    await setOf([a, b, c], ['approved', 'requested', 'confirmed'])
    await setOf([d, e], ['confirmed', 'approved'])
    const [asA, asD] = [await reqAs(a), await reqAs(d)]
    await allRefused('notLinked', async () => [
      await accountToSignIn(payload, b.id, { req: asA }),
      await accountToSignIn(payload, c.id, { req: asA }),
      await accountToSignIn(payload, e.id, { req: asD }),
      await accountToSignIn(payload, c.id, { req: asA, defaultHat: 'member' }),
    ])
  })

  it('row: an account in another set, in no set, or that is no account is refused the same way (notLinked), and nothing changes', async () => {
    const [a, b, c, d, loner] = [await make(), await make(), await make(), await make(), await make()]
    await setOf([a, b])
    await setOf([c, d])
    const [req, asLoner] = [await reqAs(a), await reqAs(loner)]
    await allRefused('notLinked', async () => {
      const out: AccountToSignInResult[] = []
      for (const id of [c.id, d.id, loner.id, '0123456789abcdef01234567', 'null', ` ${b.id}`, `${b.id} `, '', 7, null, undefined, [b.id], { id: b.id }])
        out.push(await accountToSignIn(payload, id as never, { req }))
      out.push(await accountToSignIn(payload, a.id, { req: asLoner }))
      return out
    })
  })

  it('row: the caller’s own account is refused (sameAccount), linked or not, and nothing changes', async () => {
    const [a, b, loner] = [await make(), await make(), await make()]
    await setOf([a, b])
    const into = await switchTo(a, await login(a), { account: b.id, hat: 'member' })
    const [asA, asLoner, asB] = [await reqAs(a), await reqAs(loner), await reqAs(b, into.token!)]
    await allRefused('sameAccount', async () => [
      await accountToSignIn(payload, a.id, { req: asA }),
      await accountToSignIn(payload, loner.id, { req: asLoner }),
      // In a switched session the caller's own account is the one it is acting as.
      await accountToSignIn(payload, b.id, { req: asB }),
    ])
  })

  describe('row: while blocked says no, as a host does while masquerading, it is refused (blocked)', () => {
    it.each(NOT_NULL)('blocked answering %s refuses, and nothing changes', async (_name, answer) => {
      const [a, b] = [await make(), await make()]
      await setOf([a, b])
      const req = await reqAs(a)
      answers.blocked = answer
      await allRefused('blocked', async () => [await accountToSignIn(payload, b.id, { req }), await accountToSignIn(payload, b.id, { req, defaultHat: 'admin' })])
      expect(actions).toEqual(['signIn', 'signIn'])
      delete answers.blocked
      expect((await accountToSignIn(payload, b.id, { req })).ok).toBe(true)
    })
  })

  it('row: the link is read on every call, so an answer never outlives an unlink (notLinked)', async () => {
    const [a, b, c] = [await make(), await make(), await make()]
    await setOf([a, b, c])
    // One request object for every call, as a host that keeps `req` around would make them.
    const req = await reqAs(a)
    expect((await accountToSignIn(payload, b.id, { req })).ok).toBe(true)
    expect((await unlinkAccount(await reqAs(c), { account: b.id })).ok).toBe(true)
    await allRefused('notLinked', async () => [await accountToSignIn(payload, b.id, { req })])
    expect((await accountToSignIn(payload, c.id, { req })).ok).toBe(true)
    // A row that goes straight from the database, with no unlink call, is seen as well.
    const row = (await all(MEMBERS)).find((r) => String(r.user) === c.id)!
    await payload.db.deleteOne({ collection: MEMBERS, where: { id: { equals: row.id } } })
    await allRefused('notLinked', async () => [await accountToSignIn(payload, c.id, { req })])
  })

  describe('row: the hat is the target account’s own default, and a default it no longer holds falls to the narrowest', () => {
    it('a stored default the account holds is kept, and one it lost, never held or has hidden falls to the narrowest', async () => {
      const [a, b] = [await make(), await make({ held: 'ghost,member,helper,admin' })]
      await setOf([a, b])
      const req = await reqAs(a)
      const hatFor = async (defaultHat?: string | null) => {
        const r = await accountToSignIn(payload, b.id, { req, defaultHat })
        return r.ok ? r.hat : r.reason
      }
      await payload.update({ collection: 'users', id: b.id, data: { held: 'member,helper,admin' } as never })
      expect(await hatFor('helper')).toBe('helper')
      expect(await hatFor()).toBe('member')
      expect(await hatFor(null)).toBe('member')
      expect(await hatFor('owner')).toBe('member')
      expect(await hatFor(7 as never)).toBe('member')
      // The hat is taken away: the stored default no longer counts, and the answer is the narrowest, never a wider one.
      await payload.update({ collection: 'users', id: b.id, data: { held: 'member,admin' } as never })
      const before = await snap()
      expect(await accountToSignIn(payload, b.id, { req, defaultHat: 'helper' })).toStrictEqual({ ok: true, account: b.id, hat: 'member', via: a.id, needsStepUp: false })
      expect(await snap()).toEqual(before)
      // A hidden hat is passed over like one the account doesn't hold.
      await payload.update({ collection: 'users', id: b.id, data: { held: 'member,vault,admin' } as never })
      expect(await hatFor('vault')).toBe('member')
    })

    it('it never takes the hat worn on the caller’s account', async () => {
      const [a, b, c] = [await make(), await make({ held: 'member,helper' }), await make()]
      await setOf([a, b, c])
      const token = await login(a)
      // The caller wears its widest hat, which the target doesn't hold at all.
      expect((await whoIs(token))?._worn).toBeUndefined()
      expect(await accountToSignIn(payload, b.id, { req: await reqAs(a, token) })).toMatchObject({ ok: true, hat: 'member', needsStepUp: false })
      expect(await accountToSignIn(payload, b.id, { req: await reqAs(a, token), defaultHat: 'admin' })).toMatchObject({ ok: true, hat: 'member', needsStepUp: false })
      const down = await switchTo(a, token, { hat: 'helper' })
      expect(down.ok).toBe(true)
      // The caller wears `helper` now. The target's answer is still its own narrowest hat.
      expect(await accountToSignIn(payload, c.id, { req: await reqAs(a, token) })).toMatchObject({ ok: true, hat: 'member' })
    })

    it('an account with no hats answers null, and one whose narrowest hat is hidden is refused (chooseHat)', async () => {
      const [a, none, hidden] = [await make(), await make({ held: 'none' }), await make({ held: 'ghost,admin' })]
      await setOf([a, none, hidden])
      const req = await reqAs(a)
      expect(await accountToSignIn(payload, none.id, { req, defaultHat: 'admin' })).toStrictEqual({ ok: true, account: none.id, hat: null, via: a.id, needsStepUp: false })
      await allRefused('chooseHat', async () => [await accountToSignIn(payload, hidden.id, { req }), await accountToSignIn(payload, hidden.id, { req, defaultHat: 'ghost' })])
    })
  })

  it('row: a sensitive default hat answers needsStepUp with no session, and only the switch, with its code, makes one', async () => {
    const [a, b] = [await make(), await make()]
    await setOf([a, b])
    const token = await login(a)
    const before = await snap()
    const r = await accountToSignIn(payload, b.id, { req: await reqAs(a, token), defaultHat: 'admin' })
    // Exactly these fields: no cookie, token or session id rides along.
    expect(r).toStrictEqual({ ok: true, account: b.id, hat: 'admin', via: a.id, needsStepUp: true })
    expect(asked().at(-1)).toMatchObject({ account: b.id, hat: 'admin', via: a.id, needsStepUp: true })
    expect(await snap()).toEqual(before)
    // The helper asks nobody for a code and sends none.
    expect(challenges).toEqual([])
    expect((await whoIs(token))?.id).toBe(a.id)
    // The step can't be skipped: the one way to a session still asks for the code.
    const noCode = await switchTo(a, token, { account: b.id, hat: 'admin' })
    expect(noCode).toMatchObject({ ok: false, reason: 'needsCode', status: 401 })
    expect((await whoIs(token))?.id).toBe(a.id)
    const wrong = await switchTo(a, token, { account: b.id, hat: 'admin', code: '000000' })
    expect(wrong).toMatchObject({ ok: false, reason: 'wrongCode' })
    // With a good code remembered on the session, the helper and the switch agree that none is needed.
    const up = await switchTo(a, token, { account: b.id, hat: 'admin', code: CODE })
    expect(up.ok).toBe(true)
    const back = await switchTo(b, up.token!, { account: a.id, hat: 'member' })
    expect(back.ok).toBe(true)
    expect(await accountToSignIn(payload, b.id, { req: await reqAs(a, back.token!), defaultHat: 'admin' })).toMatchObject({ ok: true, hat: 'admin', needsStepUp: false })
    // A fresh sign-in has no code remembered, so it is asked again.
    expect(await accountToSignIn(payload, b.id, { req: await reqAs(a), defaultHat: 'admin' })).toMatchObject({ ok: true, hat: 'admin', needsStepUp: true })
  })

  it('row: an account the shared link check or Payload’s own login turns away is refused (disabled, notLinkable, locked), and nothing changes', async () => {
    const [a, off, kid, locked] = [await make(), await make({ disabled: true }), await make({ minor: true }), await make()]
    await setOf([a, off])
    const [a2, a3] = [await make(), await make()]
    await setOf([a2, kid])
    await setOf([a3, locked])
    await payload.db.updateOne({ collection: 'users', id: locked.id, data: { lockUntil: new Date(Date.now() + 600_000).toISOString() }, returning: false })
    const [r1, r2, r3] = [await reqAs(a), await reqAs(a2), await reqAs(a3)]
    await allRefused('disabled', async () => [await accountToSignIn(payload, off.id, { req: r1 })])
    await allRefused('notLinkable', async () => [await accountToSignIn(payload, kid.id, { req: r2 })])
    await allRefused('locked', async () => [await accountToSignIn(payload, locked.id, { req: r3 })])
    // A lock that has run out no longer refuses.
    await payload.db.updateOne({ collection: 'users', id: locked.id, data: { lockUntil: new Date(Date.now() - 1000).toISOString() }, returning: false })
    expect((await accountToSignIn(payload, locked.id, { req: await reqAs(a3) })).ok).toBe(true)
  })

  it('row: a host hook that throws is a refusal, never a throw, and a failing onEvent handler can’t change the answer', async () => {
    const [a, b] = [await make(), await make()]
    await setOf([a, b])
    const req = await reqAs(a)
    answers.canBeLinked = boom
    await allRefused('notLinkable', async () => [await accountToSignIn(payload, b.id, { req })])
    delete answers.canBeLinked
    answers.hatsOf = boom
    await allRefused('failed', async () => [await accountToSignIn(payload, b.id, { req })])
    delete answers.hatsOf
    answers.onEvent = boom
    expect(await accountToSignIn(payload, b.id, { req })).toStrictEqual({ ok: true, account: b.id, hat: 'member', via: a.id, needsStepUp: false })
  })

  it('row: signInAnswer gives a browser the one same answer for every refusal, and no via on a yes', async () => {
    const [a, b, c, off, loner] = [await make(), await make(), await make(), await make({ disabled: true }), await make()]
    await setOf([a, b, off])
    await setOf([c, loner], ['approved', 'confirmed'])
    const req = await reqAs(a)
    const refusals: AccountToSignInResult[] = [
      await accountToSignIn(payload, b.id),
      await accountToSignIn(payload, a.id, { req }),
      await accountToSignIn(payload, c.id, { req }),
      await accountToSignIn(payload, loner.id, { req: await reqAs(c) }),
      await accountToSignIn(payload, off.id, { req }),
      await accountToSignIn(payload, 'no such account', { req }),
    ]
    answers.blocked = () => 'Stop viewing as someone else first.'
    refusals.push(await accountToSignIn(payload, b.id, { req }))
    delete answers.blocked
    // The reasons differ for server code.
    expect(refusals.map((r) => (r.ok ? 'ok' : r.reason))).toEqual(['signIn', 'sameAccount', 'notLinked', 'notLinked', 'disabled', 'notLinked', 'blocked'])
    // What may go to a browser doesn't: status, reason and words are the same, down to the last byte.
    const sent = refusals.map((r) => JSON.stringify(signInAnswer(r)))
    expect(new Set(sent).size).toBe(1)
    expect(JSON.parse(sent[0]!)).toEqual({ status: 403, body: { ok: false, reason: 'notAvailable', message: 'You can’t sign in with that account.' } })
    for (const odd of [null, undefined, {}, { ok: 'true' }, { ok: 1, account: b.id }]) expect(JSON.stringify(signInAnswer(odd as never))).toBe(sent[0])
    expect(signInAnswer(await accountToSignIn(payload, b.id, { req, defaultHat: 'admin' }))).toStrictEqual({ status: 200, body: { ok: true, account: b.id, hat: 'admin', needsStepUp: true } })
  })

  it('opens no door: the plugin adds no endpoint for it', () => {
    const paths = (payload.config.endpoints as Endpoint[]).map((e) => `${e.method} ${e.path}`).filter((e) => e.includes('/hats')).sort()
    expect(paths).toEqual(['get /hats', 'get /hats/accounts', 'get /hats/confirm', 'post /hats/confirm', 'post /hats/decouple', 'post /hats/link', 'post /hats/switch', 'post /hats/unlink'])
  })
})
