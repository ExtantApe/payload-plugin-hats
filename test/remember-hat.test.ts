import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Endpoint, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hats, hatsStateOf, MEMBERS, SESSIONS, switchSession, type Hat, type HatsUser } from '../src/index.js'
import { asPlugin } from '../src/state.js'
import { memoryKey, remembered, rememberedAt, rememberKey } from '../src/stepup.js'
import type { ResolvedHatsOptions } from '../src/types.js'

/**
 * `stepUp.rememberPer`: what a good code is remembered for. A made-up site with the role ladder
 * member < author < curator < admin (curator and admin sensitive) and a fake second factor (the code is stored on the
 * account). Each test sets `rememberPer` on the running plugin and puts it back.
 */
const LADDER = ['member', 'author', 'curator', 'admin'] as const
type Level = (typeof LADDER)[number]
type U = HatsUser & { level: Level; code?: string | null }
const hatsOf = (u: HatsUser): Hat[] => {
  const level = LADDER.indexOf((u as U).level ?? 'member')
  return LADDER.slice(0, level + 1).map((id) => ({ id, label: id[0]!.toUpperCase() + id.slice(1), sensitive: id === 'curator' || id === 'admin' }))
}
const wear = (u: HatsUser, hat: string) => ({ ...u, level: hat as Level }) as HatsUser

let payload: Payload
let mongo: MongoMemoryReplSet
const PW = 'correct-horse-battery'

beforeAll(async () => {
  // Throwaway, in memory, on 127.0.0.1 with no unix socket and its own temporary data folder.
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  const config = await buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri('hats-remember'), ensureIndexes: true }),
    collections: [
      {
        slug: 'users',
        auth: true,
        access: { update: () => true },
        fields: [
          { name: 'level', type: 'select', options: [...LADDER], defaultValue: 'member', saveToJWT: true },
          { name: 'code', type: 'text' },
        ],
      },
    ],
    plugins: [
      hats({
        hatsOf,
        wear,
        stepUp: { available: (u) => Boolean((u as U).code), verify: ({ user, code }) => code === (user as U).code },
        sendEmail: async () => {},
        linkAnswerMs: 100,
      }),
    ],
  })
  payload = await getPayload({ config })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

let n = 0
const email = (name: string) => `${name}-${++n}@example.invalid`
const make = (address: string, level: Level, code: string) => payload.create({ collection: 'users', data: { email: address, password: PW, level, code } as never }) as unknown as Promise<U>
const login = async (address: string) => (await payload.login({ collection: 'users', data: { email: address, password: PW } })).token!
const whoIs = async (token: string) => (await payload.auth({ headers: new Headers({ Authorization: `JWT ${token}` }) })).user as U | null
const endpoint = (path: string, method: string) => (payload.config.endpoints as Endpoint[]).find((e) => e.path === path && e.method === method)!
const live = () => payload.config.custom!.hats as ResolvedHatsOptions

/** Runs `fn` with `rememberPer` (and `rememberMinutes`, when given) set on the running plugin, then puts the options back. */
async function using(stepUp: { rememberPer?: unknown; rememberMinutes?: number }, fn: () => Promise<void>) {
  const opts = live() as unknown as { stepUp: Record<string, unknown> }
  const before = opts.stepUp
  opts.stepUp = { ...before, ...stepUp }
  try {
    await fn()
  } finally {
    opts.stepUp = before
  }
}

async function reqFor(token: string, body: unknown, path: string) {
  const user = await whoIs(token)
  const req = (await createLocalReq({ user: user as never }, payload)) as PayloadRequest
  ;(req as { headers: Headers }).headers = new Headers({ 'content-type': 'application/json' })
  ;(req as { url: string }).url = `https://site.example/api${path}`
  ;(req as { method: string }).method = 'POST'
  req.data = body as never
  ;(req as unknown as { json: () => Promise<unknown> }).json = async () => body
  return req
}
/** One switch through `switchSession`: the typed result, and the new token when the account changed. */
async function sw(token: string, body: Record<string, unknown>) {
  const result = await switchSession(await reqFor(token, body, '/hats/switch'), body as never)
  const token2 = result.ok && result.cookie ? result.cookie.split(';')[0]!.slice('payload-token='.length) : null
  return { ...result, reason: result.ok ? undefined : result.reason, token: token2 }
}
/** The same switch through `POST /api/hats/switch`. */
async function post(token: string, body: Record<string, unknown>) {
  const req = await reqFor(token, body, '/hats/switch')
  try {
    const res = await endpoint('/hats/switch', 'post').handler(req)
    return { status: res.status, body: JSON.parse(await res.text()) as Record<string, any> }
  } catch (e) {
    return { status: (e as { status: number }).status, body: { reason: (e as { data?: { reason?: string } }).data?.reason } as Record<string, any> }
  }
}
/** Which hats `GET /api/hats` says need a code: the account's own, and each linked account's. */
async function menu(token: string) {
  const req = await reqFor(token, undefined, '/hats')
  const body = JSON.parse(await (await endpoint('/hats', 'get').handler(req)).text())
  const asks = (list: (Hat & { needsCode: boolean })[]) => Object.fromEntries(list.map((h) => [h.id, h.needsCode]))
  return { own: asks(body.hats), linked: (body.linked as { hats: (Hat & { needsCode: boolean })[] }[]).map((l) => asks(l.hats)) }
}

/** The session record behind a token, and everything a refusal must leave alone. */
async function session(token: string) {
  const user = await whoIs(token)
  const { docs } = await payload.find({ collection: SESSIONS as never, where: { sid: { equals: hatsStateOf(user)!.sid } }, depth: 0, overrideAccess: true })
  const doc = docs[0] as unknown as { id: string; hat?: string | null; steppedUp?: Record<string, string> | null } | undefined
  return { id: doc?.id, account: user?.id, level: user?.level, hat: doc?.hat ?? null, steppedUp: doc?.steppedUp ?? null }
}
const setMemory = async (token: string, steppedUp: Record<string, string>) =>
  payload.update({ collection: SESSIONS as never, id: (await session(token)).id!, data: { steppedUp } as never, overrideAccess: true })
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const hatKey = (account: U, hat: string) => `hat:${JSON.stringify([String(account.id), hat])}`

/** Two admin accounts in one approved set, written the way the plugin writes them. */
async function pair() {
  const a = await make(email('a'), 'admin', '111111')
  const b = await make(email('b'), 'admin', '222222')
  const req = await createLocalReq({}, payload)
  const set = await asPlugin(req, () => payload.create({ collection: 'hat-links' as never, data: { requestedBy: a.id, label: 'made up' } as never, overrideAccess: true, req }))
  for (const u of [a, b]) await asPlugin(req, () => payload.create({ collection: MEMBERS as never, data: { link: set.id, user: u.id, status: 'approved' } as never, overrideAccess: true, req }))
  return { a, b, setId: String(set.id) }
}

/** Signs in, steps down to member, then gives a good code for `hat`. */
async function codeFor(account: U, hat: Level, code: string) {
  const token = await login(account.email!)
  expect((await sw(token, { hat: 'member' })).ok).toBe(true)
  expect((await sw(token, { hat, code })).ok).toBe(true)
  expect((await sw(token, { hat: 'member' })).ok).toBe(true)
  return token
}

describe("rememberPer: 'hat'", () => {
  it('a code for one hat does not cover another hat on the same account', async () => {
    await using({ rememberPer: 'hat' }, async () => {
      const x = await make(email('x'), 'admin', '111111')
      const token = await codeFor(x, 'curator', '111111')
      expect((await session(token)).steppedUp).toEqual({ [hatKey(x, 'curator')]: expect.any(String) })
      expect((await menu(token)).own).toMatchObject({ curator: false, admin: true })

      // Admin, through the function and the endpoint: asked for a code, and nothing moved.
      const before = await session(token)
      expect(await sw(token, { hat: 'admin' })).toMatchObject({ ok: false, status: 401, reason: 'needsCode' })
      const res = await post(token, { hat: 'admin' })
      expect(res.status).toBe(401)
      expect(res.body.needsCode).toBe(true)
      expect(await session(token)).toEqual(before)
      expect(before).toMatchObject({ hat: 'member', level: 'member' })

      // A wrong code is refused, and isn't remembered.
      expect(await sw(token, { hat: 'admin', code: '999999' })).toMatchObject({ ok: false, status: 403, reason: 'wrongCode' })
      expect(await session(token)).toEqual(before)

      // Curator is still remembered; admin takes its own code and gets its own entry.
      expect((await sw(token, { hat: 'curator' })).ok).toBe(true)
      expect((await sw(token, { hat: 'member' })).ok).toBe(true)
      expect((await sw(token, { hat: 'admin', code: '111111' })).ok).toBe(true)
      expect(Object.keys((await session(token)).steppedUp!).sort()).toEqual([hatKey(x, 'admin'), hatKey(x, 'curator')].sort())
      expect((await sw(token, { hat: 'member' })).ok).toBe(true)
      expect((await menu(token)).own).toMatchObject({ curator: false, admin: false })
    })
  })

  it('a code for a hat on one account does not cover the same hat on a linked account', async () => {
    const { a, b } = await pair()
    await using({ rememberPer: 'hat' }, async () => {
      const token = await codeFor(a, 'admin', '111111')
      expect((await menu(token)).linked[0]).toMatchObject({ curator: true, admin: true })
      const before = await session(token)
      expect(await sw(token, { account: b.id, hat: 'admin' })).toMatchObject({ ok: false, status: 401, reason: 'needsCode', token: null })
      expect(await session(token)).toEqual(before) // still account a, still its member hat, the old session still good
      expect(before.account).toBe(a.id)

      const into = await sw(token, { account: b.id, hat: 'admin', code: '222222' })
      expect(into.ok).toBe(true)
      expect((await whoIs(into.token!))!.id).toBe(b.id)
      // The memory travels with the person: both entries are on the new session, each for its own account and hat.
      expect(Object.keys((await session(into.token!)).steppedUp!).sort()).toEqual([hatKey(a, 'admin'), hatKey(b, 'admin')].sort())
    })
  })

  it('still expires after rememberMinutes', async () => {
    await using({ rememberPer: 'hat' }, async () => {
      const x = await make(email('x'), 'admin', '111111')
      const token = await codeFor(x, 'curator', '111111')
      await setMemory(token, { [hatKey(x, 'curator')]: minutesAgo(179) })
      expect((await sw(token, { hat: 'curator' })).ok).toBe(true)
      expect((await sw(token, { hat: 'member' })).ok).toBe(true)
      await setMemory(token, { [hatKey(x, 'curator')]: minutesAgo(181) })
      const before = await session(token)
      expect(await sw(token, { hat: 'curator' })).toMatchObject({ ok: false, status: 401, reason: 'needsCode' })
      expect((await menu(token)).own.curator).toBe(true)
      expect(await session(token)).toEqual(before)
    })
    await using({ rememberPer: 'hat', rememberMinutes: 30 }, async () => {
      const x = await make(email('x'), 'admin', '111111')
      const token = await codeFor(x, 'curator', '111111')
      await setMemory(token, { [hatKey(x, 'curator')]: minutesAgo(29) })
      expect((await sw(token, { hat: 'curator' })).ok).toBe(true)
      expect((await sw(token, { hat: 'member' })).ok).toBe(true)
      await setMemory(token, { [hatKey(x, 'curator')]: minutesAgo(31) })
      const before = await session(token)
      expect(await sw(token, { hat: 'curator' })).toMatchObject({ ok: false, status: 401, reason: 'needsCode' })
      expect(await session(token)).toEqual(before)
    })
  })

  it("an entry stored under 'account' or 'set' covers no hat", async () => {
    const { a, b, setId } = await pair()
    // A session as an earlier version, or the other settings, left it: fresh entries keyed by account and by set.
    const token = await codeFor(a, 'admin', '111111')
    expect(Object.keys((await session(token)).steppedUp!)).toEqual([String(a.id)])
    await setMemory(token, { [String(a.id)]: minutesAgo(1), [String(b.id)]: minutesAgo(1), [`set:${setId}`]: minutesAgo(1) })
    expect((await menu(token)).own).toMatchObject({ curator: false, admin: false }) // 'account' reads it

    await using({ rememberPer: 'hat' }, async () => {
      expect(await menu(token)).toMatchObject({ own: { curator: true, admin: true }, linked: [{ curator: true, admin: true }] })
      const before = await session(token)
      for (const body of [{ hat: 'curator' }, { hat: 'admin' }, { account: b.id, hat: 'admin' }]) {
        expect(await sw(token, body), JSON.stringify(body)).toMatchObject({ ok: false, status: 401, reason: 'needsCode' })
        expect(await session(token)).toEqual(before)
      }
    })
  })

  it('has no key without a hat, or with a value that is not one of the three: nothing is remembered', () => {
    const now = new Date().toISOString()
    const opts = (rememberPer: unknown) => ({ stepUp: { rememberPer } }) as unknown as ResolvedHatsOptions
    const everything = { acct: now, 'set:s1': now, [`hat:${JSON.stringify(['acct', 'admin'])}`]: now, 'hat:': now, hat: now, null: now, undefined: now }
    expect(remembered(opts('hat'), everything, 'acct', 's1', 'admin')).toBe(true)
    for (const hat of [undefined, null, '', 0, {}, ['admin']] as never[]) {
      expect(memoryKey(opts('hat'), 'acct', 's1', hat)).toBeNull()
      expect(remembered(opts('hat'), everything, 'acct', 's1', hat)).toBe(false)
    }
    expect(remembered(opts('hat'), everything, 'acct', 's1', 'curator')).toBe(false)
    expect(remembered(opts('hat'), everything, 'other', 's1', 'admin')).toBe(false)
    // An account and hat can't be spelled so that they read as another pair.
    expect(memoryKey(opts('hat'), 'a","b', null, 'c')).not.toBe(memoryKey(opts('hat'), 'a', null, 'b","c'))
    for (const per of ['Hat', 'role', '', null, 0, true, {}] as unknown[]) {
      expect(memoryKey(opts(per), 'acct', 's1', 'admin'), String(per)).toBeNull()
      expect(remembered(opts(per), everything, 'acct', 's1', 'admin'), String(per)).toBe(false)
    }
    // Unset is the default, 'account'.
    expect(memoryKey(opts(undefined), 'acct', 's1', 'admin')).toBe('acct')
    expect(memoryKey({} as ResolvedHatsOptions, 'acct', 's1', 'admin')).toBe('acct')
    // An inherited name is not an entry.
    expect(remembered(opts('account'), {}, 'toString', null, 'admin')).toBe(false)
  })

  it('a value changed to an unknown one while running asks every time, and a good code still switches', async () => {
    await using({ rememberPer: 'everything' }, async () => {
      const x = await make(email('x'), 'admin', '111111')
      const token = await codeFor(x, 'curator', '111111')
      expect((await session(token)).steppedUp ?? {}).toEqual({})
      const before = await session(token)
      expect(await sw(token, { hat: 'curator' })).toMatchObject({ ok: false, status: 401, reason: 'needsCode' })
      expect(await session(token)).toEqual(before)
    })
  })
})

describe("rememberPer: 'account' and 'set' are unchanged", () => {
  it("by default, and with 'account', a code for one hat covers every hat on that account and no other account", async () => {
    for (const stepUp of [{}, { rememberPer: 'account' }]) {
      const { a, b } = await pair()
      await using(stepUp, async () => {
        const token = await codeFor(a, 'curator', '111111')
        expect((await session(token)).steppedUp).toEqual({ [String(a.id)]: expect.any(String) })
        expect(await menu(token)).toMatchObject({ own: { curator: false, admin: false }, linked: [{ curator: true, admin: true }] })
        expect((await sw(token, { hat: 'admin' })).ok).toBe(true)
        expect((await whoIs(token))!.level).toBe('admin')
        const before = await session(token)
        expect(await sw(token, { account: b.id, hat: 'admin' })).toMatchObject({ ok: false, status: 401, reason: 'needsCode' })
        expect(await session(token)).toEqual(before)
      })
    }
  })

  it("with 'set', a code for one hat covers every hat on every account in the set", async () => {
    const { a, b, setId } = await pair()
    await using({ rememberPer: 'set' }, async () => {
      const token = await codeFor(a, 'curator', '111111')
      expect((await session(token)).steppedUp).toEqual({ [`set:${setId}`]: expect.any(String) })
      expect(await menu(token)).toMatchObject({ own: { curator: false, admin: false }, linked: [{ curator: false, admin: false }] })
      expect((await sw(token, { hat: 'admin' })).ok).toBe(true)
      const into = await sw(token, { account: b.id, hat: 'admin' })
      expect(into.ok).toBe(true)
      expect((await whoIs(into.token!))!.id).toBe(b.id)
    })
  })
})

describe('startup', () => {
  const base = { hatsOf, wear, sendEmail: async () => {} }
  const stepUp = { available: () => true, verify: () => true }
  const start = (rememberPer: unknown) => () => hats({ ...base, stepUp: { ...stepUp, rememberPer } as never })({ collections: [] } as never)

  it('refuses to start with a rememberPer that is not account, set or hat', () => {
    for (const bad of ['Hat', 'HAT', 'hats', 'role', 'per-hat', 'account,hat', ' hat', '', null, 0, 1, true, false, {}, ['hat']]) expect(start(bad), JSON.stringify(bad)).toThrow(/stepUp\.rememberPer must be 'account', 'set' or 'hat'/)
  })

  it('starts with each of the three, and with none', () => {
    // Past the option checks, this made-up config stops at the next one: it has no users collection.
    for (const good of ['account', 'set', 'hat', undefined]) expect(start(good), String(good)).toThrow(/no auth collection/)
    expect(() => hats({ ...base, stepUp })({ collections: [] } as never)).toThrow(/no auth collection/)
    expect(() => hats(base)({ collections: [] } as never)).toThrow(/no auth collection/)
  })
})

describe('rememberKey and rememberedAt, exported for a site that reads the memory itself', () => {
  const opts = (per: unknown) => ({ stepUp: { rememberPer: per } }) as unknown as ResolvedHatsOptions
  it('builds the same key the plugin stores', () => {
    for (const per of ['account', 'set', 'hat', undefined, 'bogus']) {
      for (const hat of ['admin', null, undefined, '']) {
        expect(rememberKey(per, { account: 'a1', set: 's1', hat }), `${String(per)}/${String(hat)}`).toBe(memoryKey(opts(per), 'a1', 's1', hat))
        expect(rememberKey(per, { account: 'a1', set: null, hat })).toBe(memoryKey(opts(per), 'a1', null, hat))
      }
    }
    expect(rememberKey('hat', { account: 'a1', hat: 'admin' })).toBe('hat:["a1","admin"]')
    expect(rememberKey('hat', { account: 'a1' })).toBeNull()
  })
  it('reads a remembered time only for an own, string entry', () => {
    const at = '2026-12-04T00:00:00.000Z'
    expect(rememberedAt({ k: at }, 'k')).toBe(at)
    expect(rememberedAt({ k: at }, null)).toBeNull()
    expect(rememberedAt(null, 'k')).toBeNull()
    expect(rememberedAt(undefined, 'k')).toBeNull()
    expect(rememberedAt({ k: 5 } as never, 'k')).toBeNull()
    expect(rememberedAt({}, 'toString')).toBeNull()
  })
})
