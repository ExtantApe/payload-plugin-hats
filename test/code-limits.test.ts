import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Endpoint, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { hats, hatsStateOf, MEMBERS, REQUESTS, SESSIONS, switchSession, type Hat, type HatsUser } from '../src/index.js'
import { linkWorkSettled } from '../src/state.js'
import { CODE_SENDS, CODE_TRIES, SEND, TRY } from '../src/tries.js'

/**
 * The limit on step-up codes, and the same-site check on link, unlink and decouple. Made-up accounts on a throwaway in-memory MongoDB: member < admin (admin
 * sensitive), and a fake second factor (the code is stored on the account).
 */
type U = HatsUser & { id: string; email: string; level: 'member' | 'admin'; maintainer?: boolean; code?: string | null }
const hatsOf = (u: HatsUser): Hat[] => ((u as U).level === 'admin' ? [{ id: 'member', label: 'Member' }, { id: 'admin', label: 'Admin', sensitive: true }] : [{ id: 'member', label: 'Member' }])
const wear = (u: HatsUser, hat: string) => ({ ...u, level: hat }) as HatsUser
const PW = 'correct-horse-battery'
const CODE = '135790'

let mongo: MongoMemoryReplSet
const instances: Payload[] = []
const mail: { to: string; text: string }[] = []
const sends: string[] = []
const verified: string[] = []

/** One server instance of a site that lists one other front end in `csrf`. */
async function site(db: string, key: string) {
  const config = await buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    serverURL: 'https://site.example',
    csrf: ['https://front.example'],
    db: mongooseAdapter({ url: mongo.getUri(db), ensureIndexes: true }),
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [
          { name: 'level', type: 'select', options: ['member', 'admin'], defaultValue: 'member' },
          { name: 'maintainer', type: 'checkbox' },
          { name: 'code', type: 'text' },
        ],
      },
    ],
    plugins: [
      hats({
        hatsOf,
        wear,
        canApproveLinks: ({ user }) => (user as U).maintainer === true,
        stepUp: {
          available: (u) => Boolean((u as U).code),
          verify: ({ user, code }) => {
            verified.push(String(user.id))
            return code === (user as U).code
          },
          challenge: ({ user }) => void sends.push(String(user.id)),
        },
        sendEmail: async ({ to, text }) => void mail.push({ to, text }),
        linkAnswerMs: 0,
      }),
    ],
  })
  const p = await getPayload({ config, key })
  instances.push(p)
  return p
}

let withURL: Payload
let withURL2: Payload

beforeAll(async () => {
  // Throwaway, in memory, on 127.0.0.1 with no unix socket and its own temporary data folder.
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  withURL = await site('hats-codes', 'hats-codes-a')
  // A second server instance on the same database, as behind a load balancer.
  withURL2 = await site('hats-codes', 'hats-codes-b')
}, 120_000)

afterAll(async () => {
  for (const p of instances) await p.destroy()
  await mongo?.stop()
})

beforeEach(() => {
  mail.length = 0
  sends.length = 0
  verified.length = 0
})

let n = 0
const make = async (p: Payload, extra: Partial<U> = {}) =>
  (await p.create({ collection: 'users', data: { email: `codes-${++n}@example.invalid`, password: PW, level: 'member', ...extra } as never })) as unknown as U
const login = async (p: Payload, u: U) => (await p.login({ collection: 'users', data: { email: u.email, password: PW } })).token!
const whoIs = async (p: Payload, token: string) => (await p.auth({ headers: new Headers({ Authorization: `JWT ${token}` }) })).user as U | null
const tokenFrom = (text: string) => /token=([\w-]+)/.exec(text)?.[1] ?? ''

/** A request to one of the plugin's endpoints, as Payload hands it over. `url` and `headers` are what the client sent. */
async function call(p: Payload, path: string, token: string | null, body: unknown = {}, over: { url?: string; headers?: Record<string, string> } = {}) {
  const user = token ? await whoIs(p, token) : null
  const req = (await createLocalReq({ user: (user ?? undefined) as never }, p)) as PayloadRequest
  if (!user) req.user = null
  ;(req as { headers: Headers }).headers = new Headers({ 'content-type': 'application/json', ...over.headers })
  ;(req as { method: string }).method = 'POST'
  ;(req as { url: string }).url = over.url ?? `https://site.example/api${path}`
  req.data = body as never
  ;(req as unknown as { json: () => Promise<unknown> }).json = async () => body
  try {
    const res = await (p.config.endpoints as Endpoint[]).find((e) => e.path === path && e.method === 'post')!.handler(req)
    if (path === '/hats/link') await linkWorkSettled()
    const text = await res.text()
    return { status: res.status, reason: (text.startsWith('{') ? JSON.parse(text).reason : undefined) as string | undefined }
  } catch (e) {
    if (path === '/hats/link') await linkWorkSettled()
    return { status: (e as { status?: number }).status ?? 500, reason: (e as { data?: { reason?: string } }).data?.reason }
  }
}

/** A switch through switchSession, for the session behind `token`. */
async function sw(p: Payload, token: string, input: { account?: string; hat?: string; code?: string }): Promise<{ ok: boolean; status?: number; reason?: string }> {
  const req = (await createLocalReq({ user: (await whoIs(p, token)) as never }, p)) as PayloadRequest
  Object.assign(req, { headers: new Headers({ 'content-type': 'application/json' }), method: 'POST', url: 'https://site.example/api/hats/switch' })
  const r = await switchSession(req, input)
  return r.ok ? { ok: true } : { ok: false, status: r.status, reason: r.reason }
}

/** The window passing: every count row is moved to a minute ago. */
const windowPasses = async (p: Payload) =>
  p.update({ collection: SESSIONS as never, where: { link: { in: [TRY, SEND] } }, data: { expiresAt: new Date(Date.now() - 60_000).toISOString() } as never, overrideAccess: true })

describe('step-up code limits', () => {
  /** An admin who has stepped down to member, so the next switch up asks for a code. */
  async function steppedDown(p: Payload = withURL) {
    const u = await make(p, { level: 'admin', code: CODE })
    const token = await login(p, u)
    expect((await sw(p, token, { hat: 'member' })).ok).toBe(true)
    return { u, token }
  }

  it(`refuses with tooMany after ${CODE_TRIES} wrong codes, the right one included, until the window passes`, async () => {
    const { u, token } = await steppedDown()
    for (let i = 0; i < CODE_TRIES; i++) expect(await sw(withURL, token, { hat: 'admin', code: '000000' }), `try ${i + 1}`).toEqual({ ok: false, status: 403, reason: 'wrongCode' })
    const locked = { ok: false, status: 429, reason: 'tooMany' }
    expect(await sw(withURL, token, { hat: 'admin', code: '000000' })).toEqual(locked)
    expect(await sw(withURL, token, { hat: 'admin', code: CODE })).toEqual(locked)
    // The endpoint answers the same.
    expect(await call(withURL, '/hats/switch', token, { hat: 'admin', code: CODE })).toEqual({ status: 429, reason: 'tooMany' })
    // Asking with no code sends nothing while locked.
    expect(await sw(withURL, token, { hat: 'admin' })).toEqual(locked)
    expect(sends).toEqual([])
    // Only the first tries reached the site's verify.
    expect(verified).toHaveLength(CODE_TRIES)
    // A new sign-in is the same person, and another server instance reads the same count.
    const fresh = await login(withURL, u)
    expect((await sw(withURL, fresh, { hat: 'member' })).ok).toBe(true)
    expect(await sw(withURL, fresh, { hat: 'admin', code: CODE })).toEqual(locked)
    expect(await sw(withURL2, token, { hat: 'admin', code: CODE })).toEqual(locked)
    expect((await whoIs(withURL, token))!.level).toBe('member')

    await windowPasses(withURL)
    expect(await sw(withURL, token, { hat: 'admin', code: CODE })).toEqual({ ok: true })
    expect((await whoIs(withURL, token))!.level).toBe('admin')
  })

  it('a good code clears the wrong ones before it, and one person’s misses don’t lock anyone else', async () => {
    const { u, token } = await steppedDown()
    const other = await steppedDown()
    for (let i = 0; i < CODE_TRIES - 1; i++) expect((await sw(withURL, token, { hat: 'admin', code: '000000' })).reason).toBe('wrongCode')
    expect(await sw(withURL, other.token, { hat: 'admin', code: CODE })).toEqual({ ok: true })
    expect(await sw(withURL, token, { hat: 'admin', code: CODE })).toEqual({ ok: true })
    const left = await withURL.count({ collection: SESSIONS as never, where: { and: [{ link: { equals: TRY } }, { user: { equals: u.id } }] }, overrideAccess: true })
    expect(left.totalDocs).toBe(0)
    // The count rows are never sessions: nothing signs in with them, and the person's own session is untouched.
    expect((await whoIs(withURL, token))!.id).toBe(u.id)
  })

  it('refuses the switch when a try can’t be recorded, and verify is never asked', async () => {
    const { token } = await steppedDown()
    const create = vi.spyOn(withURL, 'create').mockRejectedValueOnce(new Error('made-up failure'))
    try {
      expect(await sw(withURL, token, { hat: 'admin', code: CODE })).toEqual({ ok: false, status: 500, reason: 'failed' })
      expect(verified).toEqual([])
    } finally {
      create.mockRestore()
    }
  })

  it('still checks a good code when clearing old rows fails', async () => {
    const { token } = await steppedDown()
    const remove = vi.spyOn(withURL, 'delete').mockRejectedValue(new Error('made-up write conflict') as never)
    try {
      expect(await sw(withURL, token, { hat: 'admin', code: CODE })).toEqual({ ok: true })
    } finally {
      remove.mockRestore()
    }
  })

  it(`lets at most ${CODE_TRIES} of many tries sent at once reach verify`, async () => {
    const { token } = await steppedDown()
    const results = await Promise.all(Array.from({ length: CODE_TRIES * 3 }, () => sw(withURL, token, { hat: 'admin', code: '000000' })))
    expect(verified.length).toBeLessThanOrEqual(CODE_TRIES)
    expect(results.every((r) => r.reason === 'wrongCode' || r.reason === 'tooMany')).toBe(true)
    expect(results.filter((r) => r.reason === 'wrongCode').length).toBe(verified.length)
    expect(results.filter((r) => r.reason === 'tooMany').length).toBe(CODE_TRIES * 3 - verified.length)
  })

  it(`calls stepUp.challenge at most ${CODE_SENDS} times in the window, and still asks for the code`, async () => {
    const { u, token } = await steppedDown()
    for (let i = 0; i < CODE_SENDS + 3; i++) expect(await sw(withURL, token, { hat: 'admin' }), `ask ${i + 1}`).toEqual({ ok: false, status: 401, reason: 'needsCode' })
    expect(sends).toEqual(Array.from({ length: CODE_SENDS }, () => u.id))
    // A code sent earlier still works.
    expect(await sw(withURL, token, { hat: 'admin', code: CODE })).toEqual({ ok: true })
    expect((await sw(withURL, token, { hat: 'member' })).ok).toBe(true)

    await windowPasses(withURL)
    sends.length = 0
    // Remembered now, so no code is asked for; forget it to ask again.
    const sid = hatsStateOf(await whoIs(withURL, token))!.sid
    await withURL.update({ collection: SESSIONS as never, where: { sid: { equals: sid } }, data: { steppedUp: {} } as never, overrideAccess: true })
    expect(await sw(withURL, token, { hat: 'admin' })).toEqual({ ok: false, status: 401, reason: 'needsCode' })
    expect(sends).toEqual([u.id])
  })
})

describe('link, unlink and decouple come from this site only', () => {
  const FOREIGN: [string, Record<string, string>][] = [
    ['a foreign Origin', { origin: 'https://evil.example' }],
    ['a cross-site Sec-Fetch-Site', { 'sec-fetch-site': 'cross-site' }],
    ['a same-site (sibling) Sec-Fetch-Site', { 'sec-fetch-site': 'same-site' }],
  ]

  it('refuses a cross-site link request (crossSite 403) and sends nothing', async () => {
    const [a, b] = [await make(withURL), await make(withURL)]
    const token = await login(withURL, a)
    for (const [what, headers] of FOREIGN) expect(await call(withURL, '/hats/link', token, { email: b.email }, { headers }), what).toEqual({ status: 403, reason: 'crossSite' })
    expect(mail).toEqual([])
    expect(await call(withURL, '/hats/link', token, { email: b.email }, { headers: { origin: 'https://site.example', 'sec-fetch-site': 'same-origin' } })).toEqual({ status: 202, reason: 'linkSent' })
  })

  it('takes a link request from an origin the site lists in csrf', async () => {
    const [a, b] = [await make(withURL), await make(withURL)]
    const headers = { origin: 'https://front.example', 'sec-fetch-site': 'cross-site' }
    expect(await call(withURL, '/hats/link', await login(withURL, a), { email: b.email }, { headers })).toEqual({ status: 202, reason: 'linkSent' })
  })

  it('refuses a cross-site unlink or decouple (crossSite 403), and the set stays', async () => {
    const maint = await make(withURL, { maintainer: true })
    const [a, b] = [await make(withURL), await make(withURL)]
    expect((await call(withURL, '/hats/link', await login(withURL, a), { email: b.email })).status).toBe(202)
    for (;;) {
      const t = mail.map((m) => tokenFrom(m.text)).find(Boolean)
      if (!t) break
      mail.length = 0
      expect((await call(withURL, '/hats/confirm', null, { token: t })).status).toBe(200)
    }
    const rows = async () => (await withURL.find({ collection: MEMBERS as never, where: { user: { in: [a.id, b.id] } }, overrideAccess: true })).docs as unknown as { id: string; status: string }[]
    for (const r of await rows()) await withURL.update({ collection: MEMBERS as never, id: r.id, data: { status: 'approved' } as never, user: maint as never, overrideAccess: false })
    expect((await rows()).map((r) => r.status)).toEqual(['approved', 'approved'])

    const token = await login(withURL, a)
    for (const path of ['/hats/unlink', '/hats/decouple'])
      for (const [what, headers] of FOREIGN) expect(await call(withURL, path, token, {}, { headers }), `${path}: ${what}`).toEqual({ status: 403, reason: 'crossSite' })
    expect((await rows()).map((r) => r.status)).toEqual(['approved', 'approved'])
    expect((await call(withURL, '/hats/unlink', token, {}, { headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(200)
    expect(await rows()).toEqual([])
  })
})
