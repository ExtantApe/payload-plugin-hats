import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Endpoint, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hats, MEMBERS, SESSIONS, switchSession, type Hat, type HatsUser } from '../src/index.js'
import { showsSwitch } from '../src/endpoints.js'
import { linkWorkSettled } from '../src/state.js'
import type { ResolvedHatsOptions } from '../src/types.js'

/**
 * Hidden hats. A made-up site with the role ladder member < author < curator < admin (curator and admin sensitive),
 * notes only admins may read, and a fake second factor (the code is stored on the account). Which hats are hidden is
 * set per test: `hide` for every account, `hideFor` by email.
 */
const LADDER = ['member', 'author', 'curator', 'admin'] as const
type Level = (typeof LADDER)[number]
type U = HatsUser & { level: Level; maintainer?: boolean; code?: string | null }

let hide: Record<string, unknown> = {}
let hideFor: Record<string, Record<string, unknown>> = {}

const hatsOf = (u: HatsUser): Hat[] => {
  const level = LADDER.indexOf((u as U).level ?? 'member')
  const mine = hideFor[String(u.email)] ?? hide
  return LADDER.slice(0, level + 1).map((id) => {
    const h: Hat = { id, label: id[0]!.toUpperCase() + id.slice(1), sensitive: id === 'curator' || id === 'admin' }
    if (id in mine) (h as Record<string, unknown>).hidden = mine[id]
    return h
  })
}
const wear = (u: HatsUser, hat: string) => ({ ...u, level: hat as Level, maintainer: hat === 'admin' ? (u as U).maintainer : false }) as HatsUser

let payload: Payload
let mongo: MongoMemoryReplSet
const PW = 'correct-horse-battery'
const mail: { to: string; text: string }[] = []

beforeAll(async () => {
  // Throwaway, in memory, on 127.0.0.1 with no unix socket and its own temporary data folder.
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  const config = await buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri('hats-hidden'), ensureIndexes: true }),
    collections: [
      {
        slug: 'users',
        auth: true,
        access: { update: () => true },
        fields: [
          { name: 'level', type: 'select', options: [...LADDER], defaultValue: 'member', saveToJWT: true },
          { name: 'maintainer', type: 'checkbox' },
          { name: 'code', type: 'text' },
        ],
      },
      { slug: 'secrets', access: { read: ({ req }) => (req.user as U | null)?.level === 'admin' }, fields: [{ name: 'text', type: 'text' }] },
    ],
    plugins: [
      hats({
        hatsOf,
        wear,
        canApproveLinks: ({ user }) => Boolean((user as U).maintainer),
        stepUp: { available: (u) => Boolean((u as U).code), verify: ({ user, code }) => code === (user as U).code },
        sendEmail: async ({ to, text }) => void mail.push({ to, text }),
        linkAnswerMs: 100,
        confirmURL: ({ token }) => `https://site.example/api/hats/confirm?token=${token}`,
      }),
    ],
  })
  payload = await getPayload({ config })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

beforeEach(() => {
  hide = {}
  hideFor = {}
})

let n = 0
const email = (name: string) => `${name}-${++n}@example.invalid`
const make = (address: string, level: Level, extra: Partial<U> = {}) => payload.create({ collection: 'users', data: { email: address, password: PW, level, ...extra } as never }) as unknown as Promise<U>
const login = async (address: string) => (await payload.login({ collection: 'users', data: { email: address, password: PW } })).token!
const whoIs = async (token: string) => (await payload.auth({ headers: new Headers({ Authorization: `JWT ${token}` }) })).user as U | null
const endpoint = (path: string, method: string) => (payload.config.endpoints as Endpoint[]).find((e) => e.path === path && e.method === method)!
const canReadSecrets = async (user: U | null) => {
  try {
    await payload.find({ collection: 'secrets', user: user as never, overrideAccess: false })
    return true
  } catch {
    return false
  }
}

async function reqFor(token: string, body: unknown = {}) {
  const user = await whoIs(token)
  const req = (await createLocalReq({ user: (user ?? undefined) as never }, payload)) as PayloadRequest
  if (!user) req.user = null
  ;(req as { headers: Headers }).headers = new Headers({ 'content-type': 'application/json' })
  ;(req as { url: string }).url = 'https://site.example/api/hats/switch'
  ;(req as { method: string }).method = 'POST'
  req.data = body as never
  ;(req as unknown as { json: () => Promise<unknown> }).json = async () => body
  return req
}

/** One switch through the endpoint: ok, status, reason, message and the new token when the account changed. */
async function viaEndpoint(token: string, body: Record<string, unknown>) {
  const req = await reqFor(token, body)
  try {
    const res = await endpoint('/hats/switch', 'post').handler(req)
    const json = JSON.parse(await res.text())
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('payload-token='))
    return { ok: res.status === 200, status: res.status, reason: json.reason as string | undefined, message: undefined as string | undefined, token: cookie ? cookie.split(';')[0]!.slice('payload-token='.length) : null }
  } catch (e) {
    return { ok: false, status: (e as { status: number }).status, reason: (e as { data?: { reason?: string } }).data?.reason, message: (e as Error).message, token: null }
  }
}
/** The same switch through switchSession. */
async function viaFunction(token: string, body: Record<string, unknown>) {
  const r = await switchSession(await reqFor(token), body as never)
  return r.ok
    ? { ok: true, status: 200, reason: undefined, message: undefined, token: r.cookie ? r.cookie.split(';')[0]!.slice('payload-token='.length) : null }
    : { ok: false, status: r.status, reason: r.reason, message: r.message, token: null }
}
const PATHS = [
  ['the endpoint', viaEndpoint],
  ['switchSession', viaFunction],
] as const

async function menu(token: string) {
  const req = await reqFor(token)
  ;(req as { method: string }).method = 'GET'
  const res = await endpoint('/hats', 'get').handler(req)
  return JSON.parse(await res.text()) as Record<string, any>
}
const ids = (hs: { id: string }[]) => hs.map((h) => h.id)
const sessionOf = async (token: string) => {
  const { docs } = await payload.find({ collection: SESSIONS as never, where: { sid: { equals: (await whoIs(token))!._sid } }, depth: 0, overrideAccess: true })
  return (docs[0] as { hat?: string | null } | undefined) ?? null
}

/** Links accounts the way people do: request, both emails confirm, then a maintainer outside the set approves. */
async function link(from: U, to: U, approver: U) {
  mail.length = 0
  const req = await reqFor(await login(from.email!), { email: to.email })
  const res = await endpoint('/hats/link', 'post').handler(req)
  expect(res.status).toBe(202)
  await linkWorkSettled()
  const used = new Set<string>()
  for (;;) {
    const fresh = mail.map((m) => /token=([\w-]+)/.exec(m.text)?.[1] ?? '').filter((t) => t && !used.has(t))
    if (!fresh.length) break
    for (const t of fresh) {
      used.add(t)
      const creq = (await createLocalReq({}, payload)) as PayloadRequest
      creq.user = null
      ;(creq as { headers: Headers }).headers = new Headers({ 'content-type': 'application/json' })
      ;(creq as { method: string }).method = 'POST'
      ;(creq as { url: string }).url = 'https://site.example/api/hats/confirm'
      creq.data = { token: t } as never
      ;(creq as unknown as { json: () => Promise<unknown> }).json = async () => ({ token: t })
      expect((await endpoint('/hats/confirm', 'post').handler(creq)).status).toBe(200)
    }
  }
  const { docs } = await payload.find({ collection: MEMBERS as never, where: { status: { equals: 'confirmed' } }, depth: 0, overrideAccess: true })
  for (const d of docs) await payload.update({ collection: MEMBERS as never, id: d.id, data: { status: 'approved' } as never, user: approver as never, overrideAccess: false })
}

describe('without hidden anywhere', () => {
  it('lists every hat, sends no wearing, and switches as before', async () => {
    const a = await make(email('plain'), 'curator', { code: '111111' })
    const token = await login(a.email!)
    const m = await menu(token)
    expect(ids(m.hats)).toEqual(['member', 'author', 'curator'])
    expect('wearing' in m).toBe(false)
    expect(m.hat).toBe('curator')
    expect(m.showSwitch).toBe(true)
    expect(await viaEndpoint(token, { hat: 'member' })).toMatchObject({ ok: true })
    expect(await viaFunction(token, { hat: 'author' })).toMatchObject({ ok: true })
    expect(await viaFunction(token, { hat: 'curator' })).toMatchObject({ ok: false, reason: 'needsCode' })
  })
})

describe('a hidden hat is not offered', () => {
  it('is left out of the menu, on this account and on linked ones', async () => {
    hide = { author: true }
    const approver = await make(email('maint'), 'admin', { maintainer: true })
    const a = await make(email('a'), 'curator')
    const b = await make(email('b'), 'author')
    await link(a, b, approver)
    const m = await menu(await login(a.email!))
    expect(ids(m.hats)).toEqual(['member', 'curator'])
    expect(m.linked).toHaveLength(1)
    expect(ids(m.linked[0].hats)).toEqual(['member'])
    expect('wearing' in m).toBe(false)
  })

  for (const [name, via] of PATHS)
    it(`is refused through ${name} exactly as an unknown hat is, and nothing changes`, async () => {
      hide = { author: true }
      const a = await make(email('a'), 'curator')
      const token = await login(a.email!)
      expect(await via(token, { hat: 'member' })).toMatchObject({ ok: true })
      const unknown = await via(token, { hat: 'no-such-hat' })
      const hidden = await via(token, { hat: 'author' })
      expect(hidden).toMatchObject({ ok: false, status: 400, reason: 'chooseHat' })
      expect(hidden).toEqual(unknown)
      expect((await sessionOf(token))?.hat).toBe('member')
      expect((await whoIs(token))!.level).toBe('member')
    })

  for (const [name, via] of PATHS)
    it(`refuses a hidden sensitive hat through ${name} before asking for or checking a code`, async () => {
      hide = { curator: true }
      const a = await make(email('a'), 'admin', { code: '222222' })
      const token = await login(a.email!)
      expect(await via(token, { hat: 'member' })).toMatchObject({ ok: true })
      expect(await via(token, { hat: 'curator' })).toMatchObject({ ok: false, status: 400, reason: 'chooseHat' })
      expect(await via(token, { hat: 'curator', code: '222222' })).toMatchObject({ ok: false, status: 400, reason: 'chooseHat' })
      expect(await via(token, { hat: 'curator', code: 'wrong' })).toMatchObject({ ok: false, status: 400, reason: 'chooseHat' })
      // The offered sensitive hat still asks, as before.
      expect(await via(token, { hat: 'admin' })).toMatchObject({ ok: false, reason: 'needsCode' })
      expect(await via(token, { hat: 'admin', code: '222222' })).toMatchObject({ ok: true })
    })

  it('reads only a missing hidden or exactly false as offered', async () => {
    const values: [string, unknown, boolean][] = [
      ['true', true, false],
      ['the text "false"', 'false', false],
      ['the text "yes"', 'yes', false],
      ['1', 1, false],
      ['0', 0, false],
      ['null', null, false],
      ['an object', {}, false],
      ['false', false, true],
      ['undefined', undefined, true],
    ]
    for (const [label, value, offered] of values) {
      const a = await make(email('v'), 'curator')
      hideFor = { [a.email!]: { author: value } }
      const token = await login(a.email!)
      expect(await viaFunction(token, { hat: 'member' }), label).toMatchObject({ ok: true })
      expect(ids((await menu(token)).hats).includes('author'), label).toBe(offered)
      expect((await viaFunction(token, { hat: 'author' })).ok, label).toBe(offered)
    }
  })
})

describe('a session on a hidden hat', () => {
  it('keeps the same roles when its hat is hidden after it was put on, names it, and can switch away but not back', async () => {
    const a = await make(email('a'), 'admin', { code: '333333' })
    const token = await login(a.email!)
    expect(await viaFunction(token, { hat: 'author' })).toMatchObject({ ok: true })
    hideFor = { [a.email!]: { author: true } }
    const me = await whoIs(token)
    expect(me!.level).toBe('author')
    expect(await canReadSecrets(me)).toBe(false)
    const m = await menu(token)
    expect(m.hat).toBe('author')
    expect(m.wearing).toEqual({ id: 'author', label: 'Author' })
    expect(ids(m.hats)).toEqual(['member', 'curator', 'admin'])
    expect(m.showSwitch).toBe(true)
    expect(await viaEndpoint(token, { hat: 'author' })).toMatchObject({ ok: false, reason: 'chooseHat' })
    expect(await viaEndpoint(token, { hat: 'member' })).toMatchObject({ ok: true })
    expect((await whoIs(token))!.level).toBe('member')
  })

  it('falls to the narrowest hat when its hat is gone, even when the narrowest is hidden, never to a wider one', async () => {
    const a = await make(email('a'), 'admin', { code: '444444' })
    const token = await login(a.email!)
    expect(await viaFunction(token, { hat: 'curator', code: '444444' })).toMatchObject({ ok: true })
    hideFor = { [a.email!]: { member: true } }
    await payload.update({ collection: 'users', id: a.id, data: { level: 'author' } as never, overrideAccess: true })
    const me = await whoIs(token)
    expect(me!.level).toBe('member')
    const m = await menu(token)
    expect(m.hat).toBe('member')
    expect(m.wearing).toEqual({ id: 'member', label: 'Member' })
    expect(ids(m.hats)).toEqual(['author'])
    // One offered hat to go to, and a hidden one worn: the switch still shows, so the person can move.
    expect(m.showSwitch).toBe(true)
    expect(await viaFunction(token, { hat: 'author' })).toMatchObject({ ok: true })
  })

  it('with the full set hidden: a fresh sign-in still wears every role, can step down, can’t switch back up, and signing in again restores it', async () => {
    const a = await make(email('a'), 'admin', { code: '555555' })
    hideFor = { [a.email!]: { admin: true } }
    const token = await login(a.email!)
    expect(await canReadSecrets(await whoIs(token))).toBe(true)
    const m = await menu(token)
    expect(m.hat).toBe('admin')
    expect(m.wearing).toEqual({ id: 'admin', label: 'Admin' })
    expect(ids(m.hats)).toEqual(['member', 'author', 'curator'])
    expect(await viaEndpoint(token, { hat: 'member' })).toMatchObject({ ok: true })
    expect(await viaEndpoint(token, { hat: 'admin', code: '555555' })).toMatchObject({ ok: false, reason: 'chooseHat' })
    expect(await canReadSecrets(await whoIs(token))).toBe(false)
    expect(await canReadSecrets(await whoIs(await login(a.email!)))).toBe(true)
  })
})

describe('what shows when hats are hidden', () => {
  it('hides the switch, and refuses it, when only the hat worn is offered, or nothing is', async () => {
    const a = await make(email('a'), 'author')
    hideFor = { [a.email!]: { member: true } }
    const token = await login(a.email!)
    let m = await menu(token)
    expect(ids(m.hats)).toEqual(['author'])
    expect('wearing' in m).toBe(false)
    expect(m.showSwitch).toBe(false)
    expect(await viaFunction(token, { hat: 'author' })).toMatchObject({ ok: false, reason: 'notAvailable' })
    hideFor = { [a.email!]: { member: true, author: true } }
    m = await menu(token)
    expect(m.hats).toEqual([])
    expect(m.wearing).toEqual({ id: 'author', label: 'Author' })
    expect(m.showSwitch).toBe(false)
    expect(await viaEndpoint(token, { hat: 'member' })).toMatchObject({ ok: false, reason: 'notAvailable' })
    expect(await canReadSecrets(await whoIs(token))).toBe(false)
  })

  it('hands the site’s own showSwitch every hat, hidden ones included, with their flags', () => {
    const seen: Hat[][] = []
    const site = { showSwitch: (args: { hats: Hat[] }) => (seen.push(args.hats), true) } as unknown as ResolvedHatsOptions
    const all: Hat[] = [{ id: 'member', label: 'Member', hidden: true }, { id: 'author', label: 'Author' }]
    const user = { id: 'u1' } as HatsUser
    expect(showsSwitch(site, { user, hats: all, linked: [] }, 'author')).toBe(true)
    expect(seen).toEqual([all])
    // The default counts offered hats, plus a hidden hat worn now; without hidden it is the earlier rule.
    const none = {} as ResolvedHatsOptions
    expect(showsSwitch(none, { user, hats: all, linked: [] }, 'author')).toBe(false)
    expect(showsSwitch(none, { user, hats: all, linked: [] }, 'member')).toBe(true)
    expect(showsSwitch(none, { user, hats: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], linked: [] }, 'y')).toBe(true)
    expect(showsSwitch(none, { user, hats: [{ id: 'x', label: 'X' }], linked: [{ user, hats: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y', hidden: true }] }] }, 'x')).toBe(false)
    expect(showsSwitch(none, { user, hats: [{ id: 'x', label: 'X' }], linked: [{ user, hats: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }] }] }, 'x')).toBe(true)
  })
})

describe('a linked switch that names no hat', () => {
  async function pair() {
    const approver = await make(email('maint'), 'admin', { maintainer: true })
    const a = await make(email('a'), 'admin', { code: '666666' })
    const b = await make(email('b'), 'author', { code: '777777' })
    await link(a, b, approver)
    return { a, b }
  }

  for (const [name, via] of PATHS)
    it(`goes to the narrowest hat through ${name} when it is offered`, async () => {
      const { a, b } = await pair()
      const res = await via(await login(a.email!), { account: b.id })
      expect(res).toMatchObject({ ok: true })
      expect((await whoIs(res.token!))!.level).toBe('member')
    })

  for (const [name, via] of PATHS)
    it(`is refused through ${name} when the narrowest hat is hidden, never moving up to a wider one`, async () => {
      const { a, b } = await pair()
      hideFor = { [b.email!]: { member: true } }
      const token = await login(a.email!)
      expect(await via(token, { account: b.id })).toMatchObject({ ok: false, status: 400, reason: 'chooseHat' })
      expect((await whoIs(token))!.id).toBe(a.id)
      // Naming an offered hat still works.
      const named = await via(token, { account: b.id, hat: 'author' })
      expect(named).toMatchObject({ ok: true })
      expect((await whoIs(named.token!))!.level).toBe('author')
    })

  for (const [name, via] of PATHS)
    it(`is refused through ${name} for an account whose hats are all hidden, which the menu doesn't list`, async () => {
      const { a, b } = await pair()
      hideFor = { [b.email!]: { member: true, author: true } }
      const token = await login(a.email!)
      expect((await menu(token)).linked).toEqual([])
      expect(await via(token, { account: b.id })).toMatchObject({ ok: false, reason: 'chooseHat' })
      expect(await via(token, { account: b.id, hat: 'member' })).toMatchObject({ ok: false, reason: 'chooseHat' })
      expect(await via(token, { account: b.id, hat: 'author', code: '777777' })).toMatchObject({ ok: false, reason: 'chooseHat' })
      expect((await whoIs(token))!.id).toBe(a.id)
    })

  it('to the current account with no hat is refused, as before', async () => {
    const a = await make(email('a'), 'admin')
    hideFor = { [a.email!]: { member: true } }
    for (const [, via] of PATHS) expect(await via(await login(a.email!), {})).toMatchObject({ ok: false, status: 400, reason: 'chooseHat' })
  })
})
