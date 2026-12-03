import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Payload, type PayloadRequest, type Where } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { approveLink, checkLinks, hats, linkAccounts, LINKS, MEMBERS, REQUESTS, SESSIONS, type HatsEvent, type LinkResult } from '../src/index.js'
import { asPlugin, attachState, COLLIDED, hashToken, idOf, newToken, TELL_MS } from '../src/state.js'
import type { ResolvedHatsOptions } from '../src/types.js'

/**
 * The server linking API: `linkAccounts`, `approveLink` and `checkLinks`. On MongoDB with transactions and without
 * them (`transactionOptions: false`), with made-up accounts. A failure is injected into the database adapter, once,
 * at a named call.
 */
const MODES = ['mongo', 'mongo-notx'] as const
type Mode = (typeof MODES)[number]
type Id = string | number
type User = { id: Id; email: string; maintainer?: boolean; collection?: string }
const PW = 'correct-horse-battery'

let mongo: MongoMemoryReplSet
const instances: Payload[] = []
beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1' } })
}, 120_000)
afterAll(async () => {
  for (const p of instances) await p.destroy()
  await mongo?.stop()
})

/** Truthy answers that aren't `true`, and a thrown error: every one must be a no. */
const NOT_TRUE: [string, () => unknown][] = [
  ["'yes'", () => 'yes'],
  ['1', () => 1],
  ['a thrown error', () => {
    throw new Error('approver store down')
  }],
]
/** `blocked` answers that refuse. */
const BLOCKING: [string, () => unknown][] = [
  ['a reason', () => 'Stop masquerading first.'],
  ['true', () => true],
  ["'no'", () => 'no'],
  ['a thrown error', () => {
    throw new Error('blocked store down')
  }],
]

describe.each(MODES)('server linking on %s', (mode) => {
  let payload: Payload
  const events: HatsEvent[] = []
  const answers: { approve?: () => unknown; blocked?: () => unknown; event?: (e: HatsEvent) => unknown } = {}
  /** A failure injected once at `target`; with `before` set, that runs first instead of the failure. */
  const inj = { target: '', armed: false, fired: false, skip: 0, before: undefined as undefined | ((args: { collection?: string; data?: Record<string, unknown> }) => Promise<void>) }
  const logs: string[] = []
  const site = { refuseDelete: false }

  beforeAll(async () => {
    const config = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(`hats-server-${mode}`), ensureIndexes: true, ...(mode === 'mongo-notx' ? { transactionOptions: false as const } : {}) }),
      collections: [
        {
          slug: 'users',
          auth: true,
          fields: [
            { name: 'maintainer', type: 'checkbox' },
            { name: 'name', type: 'text' },
            { name: 'birthDate', type: 'date' }, // as an age check might store it; the plugin never reads it
          ],
          // A site's own hook, after the plugin's, that can refuse a delete.
          hooks: {
            afterDelete: [
              () => {
                if (site.refuseDelete) throw new Error('site hook refused')
              },
            ],
          },
        },
      ],
      plugins: [
        hats({
          hatsOf: () => [{ id: 'member', label: 'Member' }, { id: 'helper', label: 'Helper' }],
          wear: (u) => ({ ...u }),
          canApproveLinks: ({ user }) => (answers.approve ? (answers.approve() as boolean) : (user as User).maintainer === true),
          blocked: () => (answers.blocked ? (answers.blocked() as string | null) : null),
          sendEmail: async () => {},
          linkAnswerMs: 0,
          onEvent: (e) => {
            events.push(e)
            if (answers.event) return answers.event(e) as void
          },
        }),
      ],
    })
    payload = await getPayload({ config, key: `hats-server-${mode}` })
    instances.push(payload)
    for (const level of ['info', 'warn', 'error'] as const) {
      const orig = payload.logger[level].bind(payload.logger)
      ;(payload.logger as unknown as Record<string, unknown>)[level] = (...args: unknown[]) => {
        logs.push(JSON.stringify(args, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message } : v)))
        return (orig as (...a: unknown[]) => void)(...args)
      }
    }
    const db = payload.db as unknown as Record<string, (args: { collection?: string; data?: Record<string, unknown> }) => Promise<unknown>>
    for (const m of ['find', 'findOne', 'count', 'create', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany']) {
      const orig = db[m]!.bind(payload.db)
      db[m] = async (args) => {
        if (inj.armed && !inj.fired && `${m}:${args?.collection}` === inj.target) {
          if (inj.skip > 0) inj.skip--
          else {
            inj.fired = true
            if (inj.before) await inj.before(args)
            else throw new Error('made-up database failure')
          }
        }
        return orig(args)
      }
    }
  }, 120_000)

  beforeEach(() => {
    events.length = 0
    logs.length = 0
    delete answers.approve
    delete answers.blocked
    delete answers.event
    site.refuseDelete = false
    Object.assign(inj, { target: '', armed: false, fired: false, skip: 0, before: undefined })
  })

  let n = 0
  const make = async (extra: Partial<User> & { name?: string; birthDate?: string } = {}) =>
    (await payload.create({ collection: 'users', data: { email: `s-${mode}-${++n}@example.invalid`, password: PW, name: `Made-up Person ${n}`, birthDate: '2015-01-01T00:00:00.000Z', ...extra } as never })) as unknown as User
  /** A request as server code builds one: signed in as `user` (or nobody), optionally switched in through `via`. */
  const reqAs = async (user?: User | null, via?: User) => {
    const req = (await createLocalReq({ user: (user ? { ...user, collection: 'users' } : undefined) as never }, payload)) as PayloadRequest
    if (!user) req.user = null
    else if (via) attachState(req.user as object, { sid: 'made-up', hat: null, via: String(via.id), link: null })
    return req
  }
  const approver = () => make({ maintainer: true })
  const snapshot = async () => ({
    members: (await payload.count({ collection: MEMBERS as never, overrideAccess: true })).totalDocs,
    links: (await payload.count({ collection: LINKS as never, overrideAccess: true })).totalDocs,
    rows: JSON.stringify((await payload.find({ collection: MEMBERS as never, overrideAccess: true, limit: 0, pagination: false, depth: 0, sort: 'id' })).docs.map((d) => [d.id, (d as { status?: string }).status])),
  })
  const rowOf = async (u: User) => (await payload.find({ collection: MEMBERS as never, where: { user: { equals: u.id } }, overrideAccess: true, showHiddenFields: true, depth: 0, limit: 1 })).docs[0] as unknown as Record<string, unknown> | undefined
  const sizeOf = async (link: Id) => (await payload.count({ collection: MEMBERS as never, where: { link: { equals: link } }, overrideAccess: true })).totalDocs
  /** A set written straight through the adapter, as a host's own code might have. */
  async function rawSet(rows: Array<{ user: Id | null; status?: string; approvedBy?: Id | null; tokenHash?: string }>, link?: Id) {
    const set = link ?? ((await payload.db.create({ collection: LINKS, data: { label: 'Written by hand' } })) as { id: Id }).id
    for (const r of rows) await payload.db.create({ collection: MEMBERS, data: { link: set, status: 'confirmed', ...r } })
    return set
  }
  const expectRefused = (r: LinkResult, reason: string, status: number) => {
    expect(r).toMatchObject({ ok: false, reason, status })
    expect(typeof (r as { message: string }).message).toBe('string')
  }

  describe('linkAccounts', () => {
    it('starts a set from two unlinked accounts: one set, two confirmed rows, no token, events in order', async () => {
      const a = await make(), b = await make(), staff = await make()
      const r = await linkAccounts(await reqAs(staff), { account: a.id, with: b.id })
      expect(r).toMatchObject({ ok: true, already: false })
      if (!r.ok) return
      expect(await sizeOf(r.link)).toBe(2)
      const rows = [await rowOf(a), await rowOf(b)]
      for (const row of rows) {
        expect(row).toMatchObject({ status: 'confirmed' })
        expect(row!.tokenHash ?? null).toBeNull()
        expect(row!.confirmedAt).toBeTruthy()
        expect(String(row!.addedBy)).toBe(String(staff.id))
        expect(row!.approvedBy ?? null).toBeNull()
      }
      expect(r.rows).toEqual([{ account: a.id, status: 'confirmed' }, { account: b.id, status: 'confirmed' }])
      expect(events.map((e) => `${e.type}:${'account' in e ? e.account : ''}`)).toEqual([`link-requested:${a.id}`, `link-confirmed:${b.id}`, `link-confirmed:${a.id}`])
      for (const e of events) expect((e as { source?: string }).source).toBe('server')
    })

    it('joins an existing set, and writes rows with no signed-in user', async () => {
      const a = await make(), b = await make(), c = await make()
      const first = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      events.length = 0
      const r = await linkAccounts(await reqAs(null), { account: c.id, with: a.id })
      expect(r).toMatchObject({ ok: true, already: false, link: first.ok ? first.link : 'x' })
      expect((await rowOf(c))!.addedBy ?? null).toBeNull()
      expect(events.map((e) => e.type)).toEqual(['link-confirmed'])
    })

    it('approves on the way in when an approver outside the set asks', async () => {
      const a = await make(), b = await make(), boss = await approver()
      const r = await linkAccounts(await reqAs(boss), { account: a.id, with: b.id, approve: true })
      expect(r).toMatchObject({ ok: true, rows: [{ status: 'approved' }, { status: 'approved' }] })
      const row = (await rowOf(a))!
      expect(String(row.approvedBy)).toBe(String(boss.id))
      expect(row.approvedAt).toBeTruthy()
      expect(events.map((e) => e.type)).toEqual(['link-requested', 'link-confirmed', 'link-confirmed', 'link-approved', 'link-approved'])
    })

    it('answers a repeat with already: true, writing nothing and firing nothing', async () => {
      const a = await make(), b = await make(), boss = await approver()
      await linkAccounts(await reqAs(boss), { account: a.id, with: b.id })
      events.length = 0
      const before = await snapshot()
      for (const input of [{ account: a.id, with: b.id }, { account: b.id, with: a.id }]) expect(await linkAccounts(await reqAs(boss), input)).toMatchObject({ ok: true, already: true })
      expect(await snapshot()).toEqual(before)
      expect(events).toEqual([])
      // Asking for approval of a confirmed row in the same set approves it; asking again is a repeat.
      expect(await linkAccounts(await reqAs(boss), { account: a.id, with: b.id, approve: true })).toMatchObject({ ok: true, already: false })
      expect(events.map((e) => e.type)).toEqual(['link-approved'])
      events.length = 0
      expect(await linkAccounts(await reqAs(boss), { account: a.id, with: b.id, approve: true })).toMatchObject({ ok: true, already: true })
      expect(await linkAccounts(await reqAs(null), { account: a.id, with: b.id })).toMatchObject({ ok: true, already: true })
      expect(events).toEqual([])
    })

    it('releases open invitations held by either account', async () => {
      const a = await make(), b = await make(), stranger = await make()
      const req = await createLocalReq({}, payload)
      const held = await asPlugin(req, () =>
        payload.create({ collection: REQUESTS as never, data: { requestedBy: stranger.id, account: a.id, holds: `account:${String(a.id)}`, tokenHash: hashToken(newToken()), expiresAt: new Date(Date.now() + 3_600_000).toISOString() } as never, overrideAccess: true, req }),
      )
      expect(await linkAccounts(await reqAs(null), { account: a.id, with: b.id })).toMatchObject({ ok: true })
      const after = (await payload.findByID({ collection: REQUESTS as never, id: held.id, overrideAccess: true, depth: 0 })) as unknown as Record<string, unknown>
      expect(after.account ?? null).toBeNull()
      expect(after.tokenHash ?? null).toBeNull()
      expect(String(after.holds)).toMatch(/^none:/)
    })

    it('joins the caller’s transaction: a host error after the call rolls the rows back too', async () => {
      if (mode !== 'mongo') return
      const a = await make(), b = await make()
      const req = await reqAs(null)
      const before = await snapshot()
      req.transactionID = (await payload.db.beginTransaction()) as never
      expect(await linkAccounts(req, { account: a.id, with: b.id })).toMatchObject({ ok: true })
      await payload.db.rollbackTransaction(req.transactionID as never)
      expect(await snapshot()).toEqual(before)
    })

    it('rows it wrote unlink like any other: the set of two dissolves', async () => {
      const a = await make(), b = await make()
      const r = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      const row = (await rowOf(a))!
      await payload.delete({ collection: MEMBERS as never, id: row.id as Id, overrideAccess: true })
      expect(r.ok && (await sizeOf(r.link))).toBe(0)
    })
  })

  describe('refusals write nothing and fire nothing', () => {
    async function refusedClean(fn: () => Promise<LinkResult>, reason: string, status: number) {
      const before = await snapshot()
      events.length = 0
      expectRefused(await fn(), reason, status)
      expect(await snapshot()).toEqual(before)
      expect(events).toEqual([])
    }

    it('linkingOff when canApproveLinks isn’t set', async () => {
      const a = await make(), b = await make(), boss = await approver()
      const opts = payload.config.custom!.hats as ResolvedHatsOptions
      const saved = opts.canApproveLinks
      opts.canApproveLinks = undefined
      try {
        await refusedClean(async () => linkAccounts(await reqAs(boss), { account: a.id, with: b.id }), 'linkingOff', 409)
        await refusedClean(async () => approveLink(await reqAs(boss), { account: a.id }), 'linkingOff', 409)
      } finally {
        opts.canApproveLinks = saved
      }
    })

    for (const [what, answer] of BLOCKING)
      it(`blocked when the site’s check answers ${what}`, async () => {
        const a = await make(), b = await make(), boss = await approver()
        answers.blocked = answer
        await refusedClean(async () => linkAccounts(await reqAs(boss), { account: a.id, with: b.id }), 'blocked', 409)
        await refusedClean(async () => approveLink(await reqAs(boss), { account: a.id }), 'blocked', 409)
      })

    it('a blocked check that fails or answers oddly refuses with link wording, never the switch’s', async () => {
      const a = await make(), b = await make(), boss = await approver()
      const odd: [string, () => unknown][] = [['a thrown error', () => { throw new Error('down') }], ['a rejection', () => Promise.reject(new Error('down'))], ['true', () => true], ["''", () => ''], ["'  '", () => '  '], ['{}', () => ({})], ['0', () => 0]]
      for (const [what, answer] of odd) {
        answers.blocked = answer
        for (const r of [await linkAccounts(await reqAs(boss), { account: a.id, with: b.id }), await approveLink(await reqAs(boss), { account: a.id })]) {
          expect(r, what).toMatchObject({ ok: false, reason: 'blocked', message: 'Linking isn’t available right now. Try again later.' })
        }
      }
      // The site's own reason is passed on as it is.
      answers.blocked = () => 'Stop masquerading first.'
      expect(await linkAccounts(await reqAs(boss), { account: a.id, with: b.id })).toMatchObject({ reason: 'blocked', message: 'Stop masquerading first.' })
    })

    it('notAccount for ids that aren’t exact, and for accounts that don’t exist', async () => {
      const a = await make(), boss = await approver()
      const gone = await make()
      await payload.delete({ collection: 'users', id: gone.id, overrideAccess: true })
      const s = String(a.id)
      // The eleven spellings the unlink test uses, plus a missing account.
      const bad: unknown[] = [` ${s}`, `${s} `, `${s}x`, s.toUpperCase() === s ? `${s}z` : s.toUpperCase(), '', null, undefined, { id: a.id }, [a.id], true, 1.5, gone.id]
      for (const id of bad) {
        await refusedClean(async () => linkAccounts(await reqAs(boss), { account: id as Id, with: a.id }), 'notAccount', 404)
        await refusedClean(async () => linkAccounts(await reqAs(boss), { account: a.id, with: id as Id }), 'notAccount', 404)
        await refusedClean(async () => approveLink(await reqAs(boss), { account: id as Id }), 'notAccount', 404)
      }
    })

    it('sameAccount for one account twice', async () => {
      const a = await make()
      await refusedClean(async () => linkAccounts(await reqAs(null), { account: a.id, with: a.id }), 'sameAccount', 400)
    })

    it('otherSet when the account is in a different set', async () => {
      const a = await make(), b = await make(), c = await make(), d = await make()
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      await linkAccounts(await reqAs(null), { account: c.id, with: d.id })
      await refusedClean(async () => linkAccounts(await reqAs(null), { account: a.id, with: c.id }), 'otherSet', 409)
      const e = await make()
      await refusedClean(async () => linkAccounts(await reqAs(null), { account: a.id, with: e.id }), 'otherSet', 409)
    })

    it('setFull at maxLinked on link, on a set written past it by hand, and on approve', async () => {
      const [a, b, c, d, e] = [await make(), await make(), await make(), await make(), await make()]
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      await linkAccounts(await reqAs(null), { account: c.id, with: a.id })
      await linkAccounts(await reqAs(null), { account: d.id, with: a.id })
      await refusedClean(async () => linkAccounts(await reqAs(null), { account: e.id, with: a.id }), 'setFull', 409)
      // Five rows written by hand, four approved: nothing more joins, and the fifth can't be approved.
      const users = [await make(), await make(), await make(), await make(), await make()]
      const boss = await approver()
      await rawSet(users.map((u, i) => ({ user: u.id, status: i < 4 ? 'approved' : 'confirmed', approvedBy: i < 4 ? boss.id : null })))
      const f = await make()
      await refusedClean(async () => linkAccounts(await reqAs(boss), { account: f.id, with: users[0]!.id }), 'setFull', 409)
      await refusedClean(async () => approveLink(await reqAs(boss), { account: users[4]!.id }), 'setFull', 409)
    })

    it('notApprover with nobody signed in, and for every answer that isn’t exactly true', async () => {
      const a = await make(), b = await make(), boss = await approver()
      await refusedClean(async () => linkAccounts(await reqAs(null), { account: a.id, with: b.id, approve: true }), 'notApprover', 403)
      await refusedClean(async () => linkAccounts(await reqAs(await make()), { account: a.id, with: b.id, approve: true }), 'notApprover', 403)
      for (const [, answer] of NOT_TRUE) {
        answers.approve = answer
        await refusedClean(async () => linkAccounts(await reqAs(boss), { account: a.id, with: b.id, approve: true }), 'notApprover', 403)
      }
      delete answers.approve
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      await refusedClean(async () => approveLink(await reqAs(null), { account: a.id }), 'notApprover', 403)
      for (const [, answer] of NOT_TRUE) {
        answers.approve = answer
        await refusedClean(async () => approveLink(await reqAs(boss), { account: a.id }), 'notApprover', 403)
      }
    })

    it('a non-approver learns nothing about accounts: every case answers notApprover, the same way', async () => {
      const a = await make(), b = await make(), c = await make(), d = await make(), lone = await make(), nobody = await make()
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      await linkAccounts(await reqAs(null), { account: c.id, with: d.id })
      const gone = await make()
      await payload.delete({ collection: 'users', id: gone.id, overrideAccess: true })
      const s = String(a.id)
      const spelled = s.toUpperCase() === s ? `${s}z` : s.toUpperCase()
      const answersFor: string[] = []
      for (const id of [a.id, lone.id, gone.id, spelled, ` ${s}`]) {
        answersFor.push(JSON.stringify(await approveLink(await reqAs(nobody), { account: id })))
        answersFor.push(JSON.stringify(await approveLink(await reqAs(null), { account: id })))
      }
      // In another set, in no set, missing, same account twice: linkAccounts asking to approve.
      for (const [x, y] of [[a.id, c.id], [lone.id, (await make()).id], [gone.id, a.id], [a.id, a.id], [spelled, b.id]] as const) {
        const before = await snapshot()
        answersFor.push(JSON.stringify(await linkAccounts(await reqAs(nobody), { account: x, with: y, approve: true })))
        expect(await snapshot()).toEqual(before)
      }
      expect(new Set(answersFor)).toEqual(new Set([JSON.stringify({ ok: false, status: 403, reason: 'notApprover', message: 'You can’t approve links.' })]))
    })

    it('ownSet for an approver in the set, joining it, or signed in through an account in it', async () => {
      const a = await make(), b = await make()
      const insider = await approver()
      // Joining the set they approve.
      await refusedClean(async () => linkAccounts(await reqAs(insider), { account: insider.id, with: a.id, approve: true }), 'ownSet', 403)
      await refusedClean(async () => linkAccounts(await reqAs(insider), { account: a.id, with: insider.id, approve: true }), 'ownSet', 403)
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      await linkAccounts(await reqAs(null), { account: insider.id, with: a.id })
      const c = await make()
      // In the set already.
      await refusedClean(async () => linkAccounts(await reqAs(insider), { account: c.id, with: a.id, approve: true }), 'ownSet', 403)
      await refusedClean(async () => approveLink(await reqAs(insider), { account: a.id }), 'ownSet', 403)
      // An approver account outside the set, signed in through one inside it.
      const staff = await approver()
      await refusedClean(async () => approveLink(await reqAs(staff, a), { account: b.id }), 'ownSet', 403)
      await refusedClean(async () => linkAccounts(await reqAs(staff, a), { account: c.id, with: b.id, approve: true }), 'ownSet', 403)
    })

    it('notConfirmed for a row still waiting for its email, and for an account in no set', async () => {
      const a = await make(), b = await make(), boss = await approver()
      await rawSet([{ user: a.id, status: 'requested', tokenHash: hashToken(newToken()) }, { user: b.id }])
      await refusedClean(async () => approveLink(await reqAs(boss), { account: a.id }), 'notConfirmed', 409)
      await refusedClean(async () => linkAccounts(await reqAs(null), { account: a.id, with: b.id }), 'notConfirmed', 409)
      await refusedClean(async () => approveLink(await reqAs(boss), { account: (await make()).id }), 'notConfirmed', 409)
    })

    it('extra input keys loosen nothing', async () => {
      const [a, b, c, d, e] = [await make(), await make(), await make(), await make(), await make()]
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      await linkAccounts(await reqAs(null), { account: c.id, with: a.id })
      await linkAccounts(await reqAs(null), { account: d.id, with: a.id })
      const extra = { overrideAccess: true, maxLinked: 99, status: 'approved', context: { hatsInternal: true }, approvedBy: a.id }
      await refusedClean(async () => linkAccounts(await reqAs(null), { account: e.id, with: a.id, ...extra } as never), 'setFull', 409)
      const f = await make(), g = await make()
      await refusedClean(async () => linkAccounts(await reqAs(null), { account: f.id, with: g.id, approve: true, ...extra } as never), 'notApprover', 403)
      await refusedClean(async () => approveLink(await reqAs(null), { account: a.id, ...extra } as never), 'notApprover', 403)
    })

    it('a raw create on hat-members with overrideAccess is still refused', async () => {
      const a = await make(), b = await make()
      const r = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      const c = await make()
      await expect(payload.create({ collection: MEMBERS as never, data: { link: r.ok ? r.link : null, user: c.id, status: 'approved' } as never, overrideAccess: true })).rejects.toThrow()
    })

    it('no reason or message depends on any account field beyond existence and set membership', async () => {
      const boss = await approver()
      const shapes: string[] = []
      for (const extra of [{ birthDate: '2016-06-01T00:00:00.000Z', name: 'Made-up Child' }, { birthDate: '1980-06-01T00:00:00.000Z', name: 'Made-up Adult' }]) {
        const x = await make(extra), y = await make(extra), z = await make(extra), w = await make(extra)
        await linkAccounts(await reqAs(null), { account: x.id, with: y.id })
        await linkAccounts(await reqAs(null), { account: z.id, with: w.id })
        const results = [
          await linkAccounts(await reqAs(null), { account: x.id, with: z.id }),
          await linkAccounts(await reqAs(null), { account: x.id, with: x.id }),
          await linkAccounts(await reqAs(null), { account: x.id, with: y.id, approve: true }),
          await approveLink(await reqAs(boss, x), { account: y.id }),
        ]
        shapes.push(JSON.stringify(results))
      }
      expect(shapes[0]).toBe(shapes[1])
    })
  })

  describe('approveLink', () => {
    it('moves confirmed to approved, fills approvedBy and approvedAt, and a repeat is already', async () => {
      const a = await make(), b = await make(), boss = await approver()
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      events.length = 0
      const r = await approveLink(await reqAs(boss), { account: a.id })
      expect(r).toMatchObject({ ok: true, already: false, rows: [{ account: a.id, status: 'approved' }] })
      const row = (await rowOf(a))!
      expect(String(row.approvedBy)).toBe(String(boss.id))
      expect(row.approvedAt).toBeTruthy()
      expect(events).toHaveLength(1)
      events.length = 0
      const before = await snapshot()
      expect(await approveLink(await reqAs(boss), { account: a.id })).toMatchObject({ ok: true, already: true })
      expect(await snapshot()).toEqual(before)
      expect(events).toEqual([])
    })
  })

  describe('events', () => {
    it('carry ids only, with source server, and no names, emails or birth dates', async () => {
      const a = await make(), b = await make(), boss = await approver()
      await linkAccounts(await reqAs(boss), { account: a.id, with: b.id })
      await approveLink(await reqAs(boss), { account: a.id })
      const keys: Record<string, string[]> = {
        'link-requested': ['account', 'by', 'link', 'req', 'source', 'type'],
        'link-confirmed': ['account', 'link', 'payload', 'source', 'type'],
        'link-approved': ['account', 'by', 'link', 'req', 'source', 'type'],
      }
      expect(events.map((e) => e.type)).toEqual(['link-requested', 'link-confirmed', 'link-confirmed', 'link-approved'])
      for (const e of events) {
        expect(Object.keys(e).sort()).toEqual(keys[e.type])
        const plain = Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'req' && k !== 'payload'))
        for (const [k, v] of Object.entries(plain)) if (k !== 'type' && k !== 'source') expect(typeof v).toBe('string')
        const text = JSON.stringify(plain)
        expect(text).not.toMatch(/@|Made-up|2015/)
      }
    })

    it('the admin form’s approval goes through the bounded path: a throwing handler can’t fail it', async () => {
      const a = await make(), b = await make(), boss = await approver()
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      answers.event = (e) => {
        if (e.type === 'link-approved') throw new Error(`made-up handler failure about ${a.email}`)
      }
      const row = (await rowOf(a))!
      await payload.update({ collection: MEMBERS as never, id: row.id as Id, data: { status: 'approved' } as never, user: { ...boss, collection: 'users' } as never, overrideAccess: false })
      expect((await rowOf(a))!.status).toBe('approved')
      expect(events.map((e) => e.type)).toContain('link-approved')
      expect(logs.join('\n')).not.toContain('@example.invalid')
      expect((events.find((e) => e.type === 'link-approved') as { source?: string }).source).toBeUndefined()
    })

    it('a throwing or hanging handler doesn’t fail a server link, and the log holds only a safe name', async () => {
      const a = await make(), b = await make(), c = await make()
      answers.event = () => {
        throw new Error(`made-up handler failure about ${a.email}`)
      }
      expect(await linkAccounts(await reqAs(null), { account: a.id, with: b.id })).toMatchObject({ ok: true })
      expect(logs.join('\n')).not.toContain('@example.invalid')
      answers.event = () => new Promise(() => {})
      const started = Date.now()
      expect(await linkAccounts(await reqAs(null), { account: c.id, with: a.id })).toMatchObject({ ok: true })
      expect(Date.now() - started).toBeLessThan(5_000)
    })

    it('a hanging handler holds a call with five events for one wait at most, with events still in order', async () => {
      const boss = await approver()
      answers.event = () => new Promise(() => {})
      const started = Date.now()
      const r = await linkAccounts(await reqAs(boss), { account: (await make()).id, with: (await make()).id, approve: true })
      const took = Date.now() - started
      expect(r).toMatchObject({ ok: true })
      expect(took).toBeGreaterThanOrEqual(TELL_MS - 50)
      expect(took).toBeLessThan(TELL_MS * 2)
      expect(events.map((e) => e.type)).toEqual(['link-requested', 'link-confirmed', 'link-confirmed', 'link-approved', 'link-approved'])
      for (const e of events) expect((e as { source?: string }).source).toBe('server')
    }, 30_000)
  })

  describe('failures and races', () => {
    // Each write a new set makes: the set, the first row, the second row. The release of invitations is below.
    for (const [target, skip] of [['create:hat-links', 0], ['create:hat-members', 0], ['create:hat-members', 1]] as const)
      it(`a database error at ${target}${skip ? ' (second)' : ''} is failed, with every row undone`, async () => {
        const a = await make(), b = await make()
        const before = await snapshot()
        Object.assign(inj, { target, armed: true, fired: false, skip })
        const r = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
        const fired = inj.fired
        Object.assign(inj, { target: '', armed: false })
        expect(fired).toBe(true)
        expectRefused(r, 'failed', 500)
        expect(await snapshot()).toEqual(before)
        expect(events).toEqual([])
      })

    it('a database error releasing an open invitation is failed, with every row undone', async () => {
      const a = await make(), b = await make(), stranger = await make()
      const req = await createLocalReq({}, payload)
      await asPlugin(req, () =>
        payload.create({ collection: REQUESTS as never, data: { requestedBy: stranger.id, account: a.id, holds: `account:${String(a.id)}`, tokenHash: hashToken(newToken()), expiresAt: new Date(Date.now() + 3_600_000).toISOString() } as never, overrideAccess: true, req }),
      )
      const before = await snapshot()
      Object.assign(inj, { target: 'updateOne:hat-requests', armed: true, fired: false, skip: 0 })
      const r = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      const fired = inj.fired
      Object.assign(inj, { target: '', armed: false })
      expect(fired).toBe(true)
      expectRefused(r, 'failed', 500)
      expect(await snapshot()).toEqual(before)
      expect(events).toEqual([])
    })

    it('a database error releasing the second invitation puts the first back as it was', async () => {
      const a = await make(), b = await make(), s1 = await make(), s2 = await make()
      const req = await createLocalReq({}, payload)
      const invite = (to: User, from: User) =>
        asPlugin(req, () => payload.create({ collection: REQUESTS as never, data: { requestedBy: from.id, account: to.id, holds: `account:${String(to.id)}`, tokenHash: hashToken(newToken()), expiresAt: new Date(Date.now() + 3_600_000).toISOString() } as never, overrideAccess: true, req })) as Promise<{ id: Id }>
      const ia = await invite(a, s1), ib = await invite(b, s2)
      const read = async (id: Id) => (await payload.findByID({ collection: REQUESTS as never, id, overrideAccess: true, showHiddenFields: true, depth: 0 })) as unknown as Record<string, unknown>
      const pick = (d: Record<string, unknown>) => ({ account: String(d.account), holds: d.holds, tokenHash: d.tokenHash })
      const before = [pick(await read(ia.id)), pick(await read(ib.id))]
      const rows = await snapshot()
      Object.assign(inj, { target: 'updateOne:hat-requests', armed: true, fired: false, skip: 1 })
      const r = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      const fired = inj.fired
      Object.assign(inj, { target: '', armed: false })
      expect(fired).toBe(true)
      expectRefused(r, 'failed', 500)
      expect([pick(await read(ia.id)), pick(await read(ib.id))]).toEqual(before)
      expect(await snapshot()).toEqual(rows)
    })

    it('a set that dissolves while an account joins it: failed, the joiner’s row undone, nothing left alone', async () => {
      const a = await make(), b = await make(), c = await make()
      const first = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      const rowB = (await rowOf(b))!
      // Just before the joiner's row is written, the other member leaves; the set of two dissolves.
      inj.before = async (args) => {
        if (String(args.data?.user) === String(c.id)) await payload.delete({ collection: MEMBERS as never, id: rowB.id as Id, overrideAccess: true })
      }
      Object.assign(inj, { target: 'create:hat-members', armed: true, fired: false, skip: 0 })
      events.length = 0
      const r = await linkAccounts(await reqAs(null), { account: c.id, with: a.id })
      const fired = inj.fired
      Object.assign(inj, { target: '', armed: false, before: undefined })
      expect(fired).toBe(true)
      expectRefused(r, 'failed', 500)
      expect(await rowOf(c)).toBeUndefined()
      expect(first.ok && (await sizeOf(first.link))).toBe(0)
      // Only the leaving member's own unlink event; this call fired nothing.
      expect(events.map((e) => e.type).filter((t) => t !== 'unlinked')).toEqual([])
      expect((await checkLinks(payload)).filter((f) => first.ok && String(f.link) === String(first.link))).toEqual([])
    })

    // A dissolve running in another request at the same moment, held at three points inside it while the join runs
    // from start to end: after it has read the set (before removing the last member), just before it deletes the
    // set's record, and just after. Each point is a deterministic replay of a race the probes hit about four times
    // in six. With transactions the join must either stand in a set that exists or answer failed with nothing left;
    // without them nothing may be left alone in a set that's gone.
    for (const [point, nth, collection, when] of [
      ['after it read the set', 2, MEMBERS, 'before'],
      ['just before it deletes the set', 1, LINKS, 'before'],
      ['just after it deleted the set', 1, LINKS, 'after'],
    ] as const)
      it(`a set dissolving in another request (${point}) while an approver joins it: never leaves the joiner alone`, async () => {
        const boss = await approver(), a = await make(), b = await make(), c = await make()
        const first = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
        if (!first.ok) throw new Error('setup')
        const rowB = (await rowOf(b))!
        const db = payload.db as unknown as Record<string, (args: { collection?: string }) => Promise<unknown>>
        const saved = { deleteOne: db.deleteOne!, deleteMany: db.deleteMany! }
        let seen = 0
        let reached!: () => void
        let release!: () => void
        const atPoint = new Promise<void>((r) => (reached = r))
        const go = new Promise<void>((r) => (release = r))
        for (const m of ['deleteOne', 'deleteMany'] as const)
          db[m] = async (args) => {
            const hit = args?.collection === collection && ++seen === nth
            if (hit && when === 'before') {
              reached()
              await go
            }
            const out = await saved[m](args)
            if (hit && when === 'after') {
              reached()
              await go
            }
            return out
          }
        let dissolve: Promise<string>
        let r: LinkResult
        try {
          dissolve = payload.delete({ collection: MEMBERS as never, id: rowB.id as Id, overrideAccess: true }).then(() => 'deleted', () => 'refused')
          await atPoint
          r = await linkAccounts(await reqAs(boss), { account: c.id, with: a.id, approve: true })
          release()
          await dissolve
        } finally {
          release()
          Object.assign(db, saved)
        }
        const rowC = await rowOf(c)
        const setThere = (await payload.count({ collection: LINKS as never, where: { id: { equals: first.link } }, overrideAccess: true })).totalDocs
        const outcome = await dissolve!
        // With transactions the two can't both go through; without them the dissolve always does.
        if (mode === 'mongo') expect(r!.ok && outcome === 'deleted').toBe(false)
        // Nothing of this set or the joiner is left broken.
        expect((await checkLinks(payload)).filter((f) => String(f.link) === String(first.link) || f.rows.some((id) => rowC && String(id) === String(rowC.id)))).toEqual([])
        if (mode === 'mongo') {
          // Either the join stands in a set that still exists, or it answered failed and wrote nothing.
          if (r!.ok) {
            expect(rowC?.status).toBe('approved')
            expect(setThere).toBe(1)
            expect(await sizeOf(first.link)).toBeGreaterThanOrEqual(2)
          } else {
            expectRefused(r!, 'failed', 500)
            expect(rowC).toBeUndefined()
          }
        } else if (!r!.ok) expect(rowC).toBeUndefined()
      })

    // The dissolve held just before it deletes the set's record, so the approver's join (which writes that record)
    // goes through first and the dissolve then loses. The delete that set it off is undone, so nothing may report it:
    // no unlinked event and no revoked sessions, and the session through the leaving account still stands.
    for (const who of ['member row', 'account'] as const)
      it(`a ${who} deleted while an approver joins its set: when the delete loses, no event goes out and it says try again`, async () => {
        const boss = await approver(), a = await make(), b = await make(), c = await make()
        const first = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
        if (!first.ok) throw new Error('setup')
        const rowB = (await rowOf(b))!
        const sid = `held-${newToken()}`
        const later = new Date(Date.now() + 3600_000).toISOString()
        await payload.create({ collection: SESSIONS as never, data: { sid, user: String(a.id), via: String(b.id), link: String(first.link), hat: 'member', expiresAt: later } as never, overrideAccess: true })
        const db = payload.db as unknown as Record<string, (args: { collection?: string }) => Promise<unknown>>
        const saved = { deleteOne: db.deleteOne!, deleteMany: db.deleteMany! }
        let reached!: () => void
        let release!: () => void
        const atPoint = new Promise<void>((r) => (reached = r))
        const go = new Promise<void>((r) => (release = r))
        let seen = 0
        for (const m of ['deleteOne', 'deleteMany'] as const)
          db[m] = async (args) => {
            if (args?.collection === LINKS && ++seen === 1) {
              reached()
              await go
            }
            return await saved[m](args)
          }
        let gone: Promise<string>
        let r: LinkResult
        try {
          events.length = 0
          const del = who === 'account' ? payload.delete({ collection: 'users', id: b.id as Id, overrideAccess: true }) : payload.delete({ collection: MEMBERS as never, id: rowB.id as Id, overrideAccess: true })
          gone = del.then(() => 'deleted', (e: unknown) => (e as Error).message)
          await atPoint
          r = await linkAccounts(await reqAs(boss), { account: c.id, with: a.id, approve: true })
          release()
          await gone
        } finally {
          release()
          Object.assign(db, saved)
        }
        const outcome = await gone!
        const left = events.filter((e) => e.type === 'unlinked' || e.type === 'sessions-revoked')
        const session = (await payload.find({ collection: SESSIONS as never, where: { sid: { equals: sid } }, overrideAccess: true })).docs[0] as unknown as { revokedAt?: string }
        if (mode === 'mongo') {
          // With transactions the join wins here every time, and the delete is undone.
          expect(r!.ok).toBe(true)
          expect(outcome).toBe(COLLIDED)
          expect(left).toEqual([])
          expect((await rowOf(b))?.status).toBe(rowB.status)
          expect(session.revokedAt ?? null).toBeNull()
          expect(await sizeOf(first.link)).toBe(3)
        } else {
          // Without them the delete goes through, and its events go out after it.
          expect(outcome).toBe('deleted')
          expect(left.some((e) => e.type === 'sessions-revoked')).toBe(true)
          expect(session.revokedAt).toBeTruthy()
        }
      })

    it('events wait for the whole change: none go out while the delete is still running', async () => {
      const a = await make(), b = await make()
      const first = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      if (!first.ok) throw new Error('setup')
      const rowB = (await rowOf(b))!
      const db = payload.db as unknown as Record<string, (args: { collection?: string }) => Promise<unknown>>
      const saved = { deleteOne: db.deleteOne!, deleteMany: db.deleteMany! }
      const seenAtSetDelete: string[] = []
      for (const m of ['deleteOne', 'deleteMany'] as const)
        db[m] = async (args) => {
          if (args?.collection === LINKS) seenAtSetDelete.push(...events.map((e) => e.type))
          return await saved[m](args)
        }
      events.length = 0
      try {
        await payload.delete({ collection: MEMBERS as never, id: rowB.id as Id, overrideAccess: true })
      } finally {
        Object.assign(db, saved)
      }
      expect(seenAtSetDelete).toEqual([])
      expect(events.some((e) => e.type === 'unlinked')).toBe(true)
    })

    const later = () => new Date(Date.now() + 3600_000).toISOString()
    const sessionFor = async (user: User, via: User, link: Id) => {
      const sid = `s-${newToken()}`
      await payload.create({ collection: SESSIONS as never, data: { sid, user: String(user.id), via: String(via.id), link: String(link), hat: 'member', expiresAt: later() } as never, overrideAccess: true })
      return sid
    }
    const revoked = async (sid: string) => Boolean(((await payload.find({ collection: SESSIONS as never, where: { sid: { equals: sid } }, overrideAccess: true })).docs[0] as unknown as { revokedAt?: string })?.revokedAt)
    const userThere = async (u: User) => (await payload.count({ collection: 'users', where: { id: { equals: u.id } } })).totalDocs
    const leaving = () => events.filter((e) => e.type === 'unlinked' || e.type === 'sessions-revoked')

    // A bulk delete runs its documents side by side in one transaction. Here b's dissolve is held until an approver's
    // join has written b's set, so b loses; y (in a set of three, no dissolve) has finished by then. With
    // transactions the whole delete is undone, so neither may report anything, and y's clean-up must not have been
    // written outside the transaction.
    for (const collection of [MEMBERS, 'users'] as const)
      it(`a bulk delete (${collection}) where one document loses to a join: no events for the others, nothing of theirs left changed`, async () => {
        const boss = await approver(), a = await make(), b = await make(), c = await make(), x = await make(), y = await make(), z = await make()
        const ab = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
        const xy = await linkAccounts(await reqAs(null), { account: x.id, with: y.id })
        if (!ab.ok || !xy.ok) throw new Error('setup')
        await linkAccounts(await reqAs(null), { account: z.id, with: x.id })
        const sb = await sessionFor(a, b, ab.link), sy = await sessionFor(x, y, xy.link)
        const db = payload.db as unknown as Record<string, (args: { collection?: string }) => Promise<unknown>>
        const saved = { deleteOne: db.deleteOne!, deleteMany: db.deleteMany! }
        let reached!: () => void
        let release!: () => void
        const atPoint = new Promise<void>((r) => (reached = r))
        const go = new Promise<void>((r) => (release = r))
        let seen = 0
        for (const m of ['deleteOne', 'deleteMany'] as const)
          db[m] = async (args) => {
            if (args?.collection === LINKS && ++seen === 1) {
              reached()
              await go
            }
            return await saved[m](args)
          }
        const where: Where = collection === 'users' ? { id: { in: [b.id, y.id] } } : { user: { in: [b.id, y.id] } }
        let held: HatsEvent[] = []
        let out: { docs?: unknown[]; errors?: unknown[] } | string
        try {
          events.length = 0
          const del = payload.delete({ collection: collection as never, where, overrideAccess: true }).then(
            (r) => r as unknown as { docs?: unknown[]; errors?: unknown[] },
            (e: Error) => e.message,
          )
          await atPoint
          await new Promise((r) => setTimeout(r, 150))
          held = leaving()
          const r = await linkAccounts(await reqAs(boss), { account: c.id, with: a.id, approve: true })
          if (mode === 'mongo') expect(r.ok).toBe(true)
          release()
          out = await del
        } finally {
          release()
          Object.assign(db, saved)
        }
        if (mode === 'mongo') {
          // y had finished before b lost, and still nothing went out for it.
          expect(held).toEqual([])
          expect(leaving()).toEqual([])
          expect(typeof out === 'string' || Boolean(out.errors?.length)).toBe(true)
          expect([await revoked(sb), await revoked(sy)]).toEqual([false, false])
          expect([(await rowOf(b))?.status, (await rowOf(y))?.status]).toEqual(['confirmed', 'confirmed'])
          if (collection === 'users') expect([await userThere(b), await userThere(y)]).toEqual([1, 1])
        } else {
          // Without a transaction y's clean-up stands, so it's reported (as soon as y's hook ends).
          expect(leaving().length).toBeGreaterThan(0)
          expect(await revoked(sy)).toBe(true)
        }
      })

    it('a site hook that refuses an account deletion after the plugin’s: with transactions, no event and nothing changed', async () => {
      const a = await make(), b = await make()
      const ab = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      if (!ab.ok) throw new Error('setup')
      const sid = await sessionFor(a, b, ab.link)
      site.refuseDelete = true
      events.length = 0
      const out = await payload.delete({ collection: 'users', id: b.id, overrideAccess: true }).then(() => 'deleted', (e: Error) => e.message)
      site.refuseDelete = false
      expect(out).toBe('site hook refused')
      if (mode === 'mongo') {
        expect(leaving()).toEqual([])
        expect([await userThere(b), await revoked(sid), (await rowOf(b))?.status]).toEqual([1, false, 'confirmed'])
      } else {
        // Without a transaction the plugin's clean-up stands, and its events say so.
        expect(leaving().map((e) => e.type)).toEqual(['sessions-revoked'])
        expect(await revoked(sid)).toBe(true)
      }
    })

    it('a dissolve that fails: without transactions the events for what did change still go out; with them, none', async () => {
      const a = await make(), b = await make()
      const ab = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      if (!ab.ok) throw new Error('setup')
      const sid = await sessionFor(a, b, ab.link)
      const rowB = (await rowOf(b))!
      events.length = 0
      const out = await failing('deleteOne', LINKS, [1], () => payload.delete({ collection: MEMBERS as never, id: rowB.id as Id, overrideAccess: true }).then(() => 'deleted', (e: Error) => e.message))
      expect(out).not.toBe('deleted')
      if (mode === 'mongo') {
        expect(leaving()).toEqual([])
        expect([await revoked(sid), (await rowOf(b))?.status]).toEqual([false, 'confirmed'])
      } else {
        // b's row and session are gone for real, so they're reported.
        expect(await rowOf(b)).toBeUndefined()
        expect(await revoked(sid)).toBe(true)
        expect(leaving().map((e) => e.type)).toContain('unlinked')
        expect(leaving().map((e) => e.type)).toContain('sessions-revoked')
      }
    })

    // A plain database error in one account's clean-up doesn't end Payload's shared transaction in a bulk delete: the
    // call answers with an error and commits the rest, the failed account's writes before its error included. Every
    // session that ends up revoked must be reported, the failed account's too.
    it('a bulk account delete where one clean-up fails at the database: every revoked session is reported', async () => {
      const us: User[] = []
      const sids: string[] = []
      for (let i = 0; i < 4; i++) {
        const o = await make(), u = await make()
        const l = await linkAccounts(await reqAs(null), { account: o.id, with: u.id })
        if (!l.ok) throw new Error('setup')
        sids.push(await sessionFor(o, u, l.link))
        us.push(u)
      }
      events.length = 0
      const out = await failing('deleteOne', LINKS, [1], () =>
        payload.delete({ collection: 'users', where: { id: { in: us.map((u) => u.id) } }, overrideAccess: true }).then(
          (r) => r as unknown as { errors?: unknown[] },
          (e: Error) => e.message,
        ),
      )
      expect(typeof out === 'string' || Boolean(out.errors?.length)).toBe(true)
      const revokedNow = (await Promise.all(sids.map(revoked))).filter(Boolean).length
      const deleted = (await Promise.all(us.map(userThere))).filter((n) => n === 0).length
      expect(revokedNow).toBeGreaterThan(0)
      expect(events.filter((e) => e.type === 'sessions-revoked')).toHaveLength(revokedNow)
      if (mode === 'mongo') expect([deleted, revokedNow]).toEqual([4, 4])
    })

    // The transaction ends between the plugin's check and the database call itself, as when a sibling document of a
    // bulk delete fails (with `bulkOperationsSingleTransaction`, or a lost join) while this one's clean-up is running.
    // The rollback runs right before the adapter's delete of the member row, so the interleaving is forced: the row
    // must not be deleted outside the transaction. Once with `req.transactionID` still set (Payload has removed the
    // session and is still aborting it) and once with it cleared.
    for (const cleared of [false, true])
      it(`a transaction ended just before the clean-up's own write (${cleared ? 'id cleared' : 'id still set'}): nothing written outside it`, async () => {
        if (mode !== 'mongo') return
        const a = await make(), b = await make()
        const ab = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
        if (!ab.ok) throw new Error('setup')
        const sid = await sessionFor(a, b, ab.link)
        const req = await createLocalReq({}, payload)
        const tx = (await payload.db.beginTransaction()) as string
        req.transactionID = tx
        const db = payload.db as unknown as Record<string, (args: { collection?: string }) => Promise<unknown>>
        const orig = db.deleteOne!
        let killed = false
        db.deleteOne = async (args) => {
          if (args?.collection === MEMBERS && !killed) {
            killed = true
            await payload.db.rollbackTransaction(tx)
            if (cleared) delete req.transactionID
          }
          return orig(args)
        }
        let out: string
        try {
          events.length = 0
          out = await payload.delete({ collection: 'users', id: b.id, overrideAccess: true, req }).then(
            () => 'deleted',
            (e: Error) => e.message,
          )
        } finally {
          db.deleteOne = orig
        }
        expect(killed).toBe(true)
        expect(out).not.toBe('deleted')
        expect([(await rowOf(a))?.status, (await rowOf(b))?.status, await userThere(b), await revoked(sid)]).toEqual(['confirmed', 'confirmed', 1, false])
        expect(leaving()).toEqual([])
      })

    it('deleting an account leaves sets it didn’t start untouched, one whose starter was deleted before included', async () => {
      const a = await make(), b = await make(), c = await make(), d = await make(), e = await make(), loner = await make()
      const ab = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      const cd = await linkAccounts(await reqAs(null), { account: c.id, with: d.id })
      if (!ab.ok || !cd.ok) throw new Error('setup')
      await linkAccounts(await reqAs(null), { account: e.id, with: c.id })
      const setOf = async (id: Id) => (await payload.findByID({ collection: LINKS as never, id, depth: 0, overrideAccess: true })) as unknown as { requestedBy?: unknown; label: string; updatedAt: string }
      // cd's starter goes first; two accounts are left, so the set stays, cleared and relabeled.
      const starter = idOf((await setOf(cd.link)).requestedBy)
      await payload.delete({ collection: 'users', id: [c, d, e].find((u) => String(u.id) === starter)!.id, overrideAccess: true })
      const cleared = await setOf(cd.link)
      expect([cleared.requestedBy ?? null, cleared.label]).toEqual([null, 'Started by a deleted account'])
      const before = [await setOf(ab.link), cleared]
      await new Promise((r) => setTimeout(r, 20))
      // From then on, deleting an unrelated account writes neither set.
      await payload.delete({ collection: 'users', id: loner.id, overrideAccess: true })
      expect([await setOf(ab.link), await setOf(cd.link)]).toEqual(before)
    })

    /** Fails the listed calls (1-based) of one adapter method on one collection, for the length of `fn`. */
    async function failing<T>(method: string, collection: string, calls: number[], fn: () => Promise<T>): Promise<T> {
      const db = payload.db as unknown as Record<string, (args: { collection?: string }) => Promise<unknown>>
      const orig = db[method]!
      let count = 0
      db[method] = async (args) => {
        if (args?.collection === collection && calls.includes(++count)) throw new Error('made-up database failure')
        return orig(args)
      }
      try {
        return await fn()
      } finally {
        db[method] = orig
      }
    }

    it('an invitation that can’t be put back: failed, no link left standing, and a retry links afresh', async () => {
      const boss = await approver(), c = await make(), d = await make(), s1 = await make(), s2 = await make()
      const req = await createLocalReq({}, payload)
      const invite = (to: User, from: User) =>
        asPlugin(req, () => payload.create({ collection: REQUESTS as never, data: { requestedBy: from.id, account: to.id, holds: `account:${String(to.id)}`, tokenHash: hashToken(newToken()), expiresAt: new Date(Date.now() + 3_600_000).toISOString() } as never, overrideAccess: true, req })) as Promise<{ id: Id }>
      const ic = await invite(c, s1)
      await invite(d, s2)
      // The first invitation is released, the second fails to release, and putting the first back fails too.
      const r = await failing('updateOne', REQUESTS, [2, 3], async () => linkAccounts(await reqAs(boss), { account: c.id, with: d.id, approve: true }))
      expectRefused(r, 'failed', 500)
      expect((r as { message: string }).message).toMatch(/nothing is linked/)
      expect((r as { message: string }).message).toMatch(/sent again/)
      expect(await rowOf(c)).toBeUndefined()
      expect(await rowOf(d)).toBeUndefined()
      const left = (await payload.findByID({ collection: REQUESTS as never, id: ic.id, overrideAccess: true, showHiddenFields: true, depth: 0 })) as unknown as { holds: string; account?: unknown }
      expect(left.holds.startsWith('none:')).toBe(true)
      expect(left.account ?? null).toBeNull()
      expect(logs.join('\n')).toMatch(/couldn’t be put back/)
      const again = await linkAccounts(await reqAs(boss), { account: c.id, with: d.id, approve: true })
      expect(again).toMatchObject({ ok: true, already: false })
    })

    it('an undo that can’t remove its own rows says the accounts may still be linked', async () => {
      const a = await make(), b = await make(), stranger = await make()
      const req = await createLocalReq({}, payload)
      await asPlugin(req, () =>
        payload.create({ collection: REQUESTS as never, data: { requestedBy: stranger.id, account: a.id, holds: `account:${String(a.id)}`, tokenHash: hashToken(newToken()), expiresAt: new Date(Date.now() + 3_600_000).toISOString() } as never, overrideAccess: true, req }),
      )
      const r = await failing('updateOne', REQUESTS, [1], () => failing('deleteOne', MEMBERS, [1], async () => linkAccounts(await reqAs(null), { account: a.id, with: b.id })))
      expectRefused(r, 'failed', 500)
      expect((r as { message: string }).message).toMatch(/may still be linked/)
      expect(events).toEqual([])
    })

    it('a transaction id that is a promise: joined when it resolves, refused with nothing written when it rejected', async () => {
      if (mode !== 'mongo') return
      const a = await make(), b = await make(), c = await make(), d = await make()
      const req = await reqAs(null)
      const tx = await payload.db.beginTransaction()
      req.transactionID = Promise.resolve(tx) as never
      expect(await linkAccounts(req, { account: a.id, with: b.id })).toMatchObject({ ok: true })
      await payload.db.rollbackTransaction(tx as never)
      expect(await rowOf(a)).toBeUndefined()
      const req2 = await reqAs(null)
      const rejected = Promise.reject(new Error('made-up start failure'))
      rejected.catch(() => {})
      req2.transactionID = rejected as never
      const before = await snapshot()
      const r = await linkAccounts(req2, { account: c.id, with: d.id })
      expectRefused(r, 'failed', 500)
      expect((r as { message: string }).message).toMatch(/already ended/)
      expect(await snapshot()).toEqual(before)
    })

    it('a database error inside the host’s transaction: failed, says the transaction ended, and leaves nothing', async () => {
      if (mode !== 'mongo') return
      const a = await make(), b = await make()
      const req = await reqAs(null)
      req.transactionID = (await payload.db.beginTransaction()) as never
      await payload.create({ collection: 'users', data: { email: `s-${mode}-host-${++n}@example.invalid`, password: PW } as never, req })
      Object.assign(inj, { target: 'create:hat-members', armed: true, fired: false, skip: 1 })
      const r = await linkAccounts(req, { account: a.id, with: b.id })
      Object.assign(inj, { target: '', armed: false })
      expectRefused(r, 'failed', 500)
      expect((r as { message: string }).message).toMatch(/ended the request’s transaction/)
      // Payload aborted the transaction and cleared the id: the host's own earlier write is gone too.
      expect(req.transactionID ?? null).toBeNull()
      expect((await payload.count({ collection: 'users', where: { email: { equals: `s-${mode}-host-${n}@example.invalid` } } })).totalDocs).toBe(0)
      expect(await rowOf(a)).toBeUndefined()
      expect(await rowOf(b)).toBeUndefined()
      expect(logs.join('\n')).not.toContain('@example.invalid')
    })

    it('a transaction already rolled back: failed, and nothing is written outside it', async () => {
      if (mode !== 'mongo') return
      const a = await make(), b = await make(), c = await make(), d = await make(), boss = await approver()
      await linkAccounts(await reqAs(null), { account: c.id, with: d.id })
      const dead = async (user: User | null) => {
        const req = await reqAs(user)
        const tx = await payload.db.beginTransaction()
        await payload.db.rollbackTransaction(tx as never)
        req.transactionID = tx as never
        return req
      }
      events.length = 0
      const before = await snapshot()
      const results = [
        await linkAccounts(await dead(null), { account: a.id, with: b.id }),
        await linkAccounts(await dead(boss), { account: a.id, with: b.id, approve: true }),
        await approveLink(await dead(boss), { account: c.id }),
      ]
      for (const r of results) {
        expectRefused(r, 'failed', 500)
        expect((r as { message: string }).message).toMatch(/already ended/)
      }
      expect(await snapshot()).toEqual(before)
      expect(events).toEqual([])
    })

    it('a database error while approving is failed, and the row stays confirmed', async () => {
      const a = await make(), b = await make(), boss = await approver()
      await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
      events.length = 0
      Object.assign(inj, { target: 'updateOne:hat-members', armed: true, fired: false, skip: 0 })
      const r = await approveLink(await reqAs(boss), { account: a.id })
      const fired = inj.fired
      Object.assign(inj, { target: '', armed: false })
      expect(fired).toBe(true)
      expectRefused(r, 'failed', 500)
      expect((await rowOf(a))!.status).toBe('confirmed')
      expect(events).toEqual([])
    })

    it('two calls putting one account into two sets at once: one succeeds, one gets otherSet', async () => {
      const a = await make(), b = await make(), c = await make()
      const results = await Promise.all([linkAccounts(await reqAs(null), { account: a.id, with: b.id }), linkAccounts(await reqAs(null), { account: a.id, with: c.id })])
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      expect(results.find((r) => !r.ok)).toMatchObject({ reason: 'otherSet' })
      expect(await payload.count({ collection: MEMBERS as never, where: { user: { equals: a.id } }, overrideAccess: true }).then((x) => x.totalDocs)).toBe(1)
      // The loser's set and row were undone.
      const loser = results[0]!.ok ? c : b
      expect(await rowOf(loser)).toBeUndefined()
    })

    it('several calls filling one set at once never leave more than maxLinked rows', async () => {
      for (let round = 0; round < 3; round++) {
        const a = await make(), b = await make()
        const r = await linkAccounts(await reqAs(null), { account: a.id, with: b.id })
        const joiners = [await make(), await make(), await make(), await make()]
        await Promise.all(joiners.map(async (j) => linkAccounts(await reqAs(null), { account: j.id, with: a.id })))
        expect(await sizeOf(r.ok ? r.link : 'x')).toBeLessThanOrEqual(4)
      }
    })

    it('an account deleted during the call leaves no row pointing at it', async () => {
      const a = await make(), b = await make()
      answers.event = undefined
      // Delete the joining account just after its row is written, before the call checks again.
      let armed = true
      const db = payload.db as unknown as Record<string, (args: { collection?: string; data?: { user?: unknown } }) => Promise<unknown>>
      const orig = db.create!
      db.create = async (args) => {
        const out = await orig(args)
        if (armed && args.collection === MEMBERS && String(args.data?.user) === String(a.id)) {
          armed = false
          await payload.db.deleteOne({ collection: 'users', where: { id: { equals: a.id } } })
        }
        return out
      }
      try {
        expectRefused(await linkAccounts(await reqAs(null), { account: a.id, with: b.id }), 'notAccount', 404)
      } finally {
        db.create = orig
      }
      expect(await rowOf(a)).toBeUndefined()
      expect(await rowOf(b)).toBeUndefined()
    })
  })

  describe('checkLinks', () => {
    it('lists hand-written sets that break the rules, by id only, and changes nothing', async () => {
      const boss = await approver()
      const good = await linkAccounts(await reqAs(null), { account: (await make()).id, with: (await make()).id })
      const five = [await make(), await make(), await make(), await make(), await make()]
      const over = await rawSet(five.map((u) => ({ user: u.id })))
      const p = [await make(), await make()]
      const noApprover = await rawSet([{ user: p[0]!.id, status: 'approved' }, { user: p[1]!.id }])
      const q = [await make(), await make()]
      const self = await rawSet([{ user: q[0]!.id, status: 'approved', approvedBy: q[1]!.id }, { user: q[1]!.id }])
      const t = [await make(), await make()]
      const token = await rawSet([{ user: t[0]!.id, tokenHash: hashToken(newToken()) }, { user: t[1]!.id }])
      const alone = await rawSet([{ user: (await make()).id }])
      const gone = await make()
      const missing = await rawSet([{ user: gone.id }, { user: (await make()).id }])
      await payload.db.deleteOne({ collection: 'users', where: { id: { equals: gone.id } } })
      void boss
      const before = await snapshot()
      const found = await checkLinks(payload)
      expect(await snapshot()).toEqual(before)
      const of = (link: Id) => found.find((f) => String(f.link) === String(link))?.problems ?? []
      expect(of(over)).toEqual(['overFull'])
      expect(of(noApprover)).toEqual(['noApprover'])
      expect(of(self)).toEqual(['selfApproved'])
      expect(of(token)).toEqual(['liveToken'])
      expect(of(alone)).toEqual(['alone'])
      expect(of(missing)).toEqual(['missingAccount'])
      expect(good.ok && of(good.link)).toEqual([])
      expect(JSON.stringify(found)).not.toMatch(/@|Made-up/)
      // Also callable with a request.
      expect((await checkLinks(await reqAs(null))).length).toBe(found.length)
    })
  })
})
