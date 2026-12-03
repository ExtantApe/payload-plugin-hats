import type { Payload, PayloadRequest } from 'payload'

import { blockedBy } from './access.js'
import { approvalRefusal } from './approval.js'
import { exactId, labelOf, loadUser, members, membershipOf } from './endpoints.js'
import { asPlugin, changeWhere, DISSOLVING, hatsOptions, idOf, newToken, relId, removeWhere, serial, tell, withMark } from './state.js'
import { LINKS, MEMBERS, REQUESTS, type HatsEvent, type HatsUser, type ResolvedHatsOptions } from './types.js'

/** Why `linkAccounts` or `approveLink` refused. Each comes with a fixed status; see the README for the table. */
export type LinkReason = 'linkingOff' | 'blocked' | 'notAccount' | 'sameAccount' | 'otherSet' | 'setFull' | 'notApprover' | 'ownSet' | 'notConfirmed' | 'failed'

export type LinkRowStatus = 'requested' | 'confirmed' | 'approved'

/**
 * What a server link came to. `rows` are the member rows of the accounts the call named, as they stand after it.
 * `already` is true when the call asked for what was already so: nothing was written and no event fired.
 */
export type LinkResult =
  | { ok: true; link: string | number; rows: Array<{ account: string | number; status: LinkRowStatus }>; already: boolean }
  | { ok: false; status: number; reason: LinkReason; message: string }

export type LinkInput = {
  /** The account joining. */
  account: string | number
  /** An account already in the set, or one to start a set with. */
  with: string | number
  /** Approve the new rows too, as `req.user`. Default false: they wait for an approver. */
  approve?: boolean
}

export type ApproveInput = {
  /** An account whose member row is confirmed. */
  account: string | number
}

type Refusal = Extract<LinkResult, { ok: false }>
type Row = { id: string; link: unknown; user: unknown; status: LinkRowStatus }

class Refused extends Error {
  constructor(readonly result: Refusal) {
    super(result.reason)
  }
}
const STATUS: Record<LinkReason, number> = { linkingOff: 409, blocked: 409, notAccount: 404, sameAccount: 400, otherSet: 409, setFull: 409, notApprover: 403, ownSet: 403, notConfirmed: 409, failed: 500 }
const refusal = (reason: LinkReason, message: string): Refusal => ({ ok: false, status: STATUS[reason], reason, message })
const refuse = (reason: LinkReason, message: string): never => {
  throw new Refused(refusal(reason, message))
}
const MESSAGES = {
  linkingOff: 'Linking accounts isn’t turned on here.',
  notAccount: 'There’s no such account.',
  sameAccount: 'An account can’t be linked with itself.',
  otherSet: 'That account is already in another linked set.',
  notConfirmed: 'That account isn’t waiting for approval.',
  failed: 'Linking didn’t work. Try again.',
}
const setFullMessage = (opts: ResolvedHatsOptions) => `A set can hold at most ${opts.maxLinked} accounts.`
const RANK: Record<LinkRowStatus, number> = { requested: 0, confirmed: 1, approved: 2 }

/** Runs a server link, turning every refusal and every unexpected error into a result. Never throws. */
async function settle(req: PayloadRequest, what: string, fn: () => Promise<LinkResult>): Promise<LinkResult> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof Refused) return error.result
    req.payload?.logger?.warn({ msg: `Hats: ${what} failed after an unexpected error` })
    return refusal('failed', MESSAGES.failed)
  }
}

/** Linking on, and the site's `blocked` allowing it, read exactly as the endpoints read them. */
async function gate(req: PayloadRequest, opts: ResolvedHatsOptions) {
  if (!opts.canApproveLinks) refuse('linkingOff', MESSAGES.linkingOff)
  if (opts.blocked) {
    const ask = opts.blocked
    const why = await blockedBy(() => ask(req))
    if (why !== null) refuse('blocked', why)
  }
}

/** The account for an id written exactly as the users collection writes its ids, or `notAccount`. */
async function accountFor(req: PayloadRequest, opts: ResolvedHatsOptions, v: unknown) {
  if (!exactId(req, opts, v)) return refuse('notAccount', MESSAGES.notAccount)
  const user = await loadUser(req, String(v))
  // A database may read another spelling as the same id (MongoDB takes an ObjectId in capitals); only the exact one counts.
  if (!user || String(user.id) !== String(v)) refuse('notAccount', MESSAGES.notAccount)
  return user!
}

/** The signed-in account on `req`, when it's one of the site's users, else null. */
const actingId = (req: PayloadRequest, opts: ResolvedHatsOptions) => {
  const u = req.user as HatsUser | null
  return u && u.collection === opts.users ? u.id : null
}

/** Removes the rows and set a call made, under the dissolving mark so the set isn't dissolved part way. */
async function undo(req: PayloadRequest, made: { link?: string; rows: string[] }) {
  await withMark(req, DISSOLVING, () =>
    asPlugin(req, async () => {
      for (const id of made.rows) await removeWhere(req.payload, { collection: MEMBERS as never, where: { id: { equals: id } }, overrideAccess: true, req })
      if (made.link) await removeWhere(req.payload, { collection: LINKS as never, where: { id: { equals: made.link } }, overrideAccess: true, req })
    }),
  )
}

const rowsOf = async (req: PayloadRequest, users: HatsUser[]) => {
  const out: Array<{ account: string | number; status: LinkRowStatus }> = []
  for (const u of users) {
    const row = await membershipOf(req, String(u.id))
    if (row) out.push({ account: u.id, status: row.status as LinkRowStatus })
  }
  return out
}

const fire = (req: PayloadRequest, event: HatsEvent) => tell(req.payload, req, event)

/**
 * Approves one confirmed row as `req.user`. Shared by `approveLink` and a repeat `linkAccounts` that asks for
 * approval. The approval rule is the admin form's (`approvalRefusal`), run before the write; the count runs again
 * after it, so two approvals racing for the last place can't both stay.
 */
async function approveRow(req: PayloadRequest, opts: ResolvedHatsOptions, row: Row) {
  const link = idOf(row.link)
  const refused = await approvalRefusal(req, opts, { link, approving: 1, except: String(row.id) })
  if (refused) refuse(refused.reason, refused.message)
  const by = actingId(req, opts)!
  await serial(req, () =>
    asPlugin(req, async () => {
      await req.payload.update({ collection: MEMBERS as never, id: row.id, data: { status: 'approved', approvedBy: relId(req.payload, opts.users, by), approvedAt: new Date().toISOString() } as never, overrideAccess: true, req })
      const approved = await req.payload.count({ collection: MEMBERS as never, where: { and: [{ link: { equals: link } }, { status: { equals: 'approved' } }] }, overrideAccess: true, req })
      if (approved.totalDocs > opts.maxLinked) {
        await req.payload.update({ collection: MEMBERS as never, id: row.id, data: { status: 'confirmed', approvedBy: null, approvedAt: null } as never, overrideAccess: true, req })
        refuse('setFull', setFullMessage(opts))
      }
    }),
  )
  await fire(req, { type: 'link-approved', req, link, account: idOf(row.user), by: String(by), source: 'server' })
}

async function linkCore(req: PayloadRequest, input: LinkInput): Promise<LinkResult> {
  const opts = hatsOptions(req.payload)
  await gate(req, opts)
  const account = await accountFor(req, opts, input.account)
  const other = await accountFor(req, opts, input.with)
  const a = String(account.id)
  const w = String(other.id)
  if (a === w) refuse('sameAccount', MESSAGES.sameAccount)
  const approve = input.approve === true
  const want: LinkRowStatus = approve ? 'approved' : 'confirmed'

  const mineA = await membershipOf(req, a)
  const mineW = await membershipOf(req, w)
  const existing = mineW ? idOf(mineW.link) : null

  // A repeat: the account is in the set already. Same or higher status is done; a confirmed row asked to be approved
  // is approved as `approveLink` would. A row still waiting for its own email isn't confirmed by the server.
  if (mineA) {
    if (!existing || idOf(mineA.link) !== existing) refuse('otherSet', MESSAGES.otherSet)
    const row = mineA as unknown as Row
    if (RANK[row.status] >= RANK[want]) return { ok: true, link: relId(req.payload, LINKS, existing)!, rows: await rowsOf(req, [account, other]), already: true }
    if (row.status === 'requested') refuse('notConfirmed', MESSAGES.notConfirmed)
    await approveRow(req, opts, row)
    return { ok: true, link: relId(req.payload, LINKS, existing)!, rows: await rowsOf(req, [account, other]), already: false }
  }

  const adding = existing ? 1 : 2
  // Rows of every status count, so a set written by hand past the limit is never added to.
  if (existing && (await members(req, existing)).length + adding > opts.maxLinked) refuse('setFull', setFullMessage(opts))
  if (approve) {
    const refused = await approvalRefusal(req, opts, { link: existing, joining: existing ? [a] : [a, w], approving: adding })
    if (refused) refuse(refused.reason, refused.message)
  }

  const by = actingId(req, opts)
  const made: { link?: string; rows: string[] } = { rows: [] }
  const now = new Date().toISOString()
  const rowData = (user: HatsUser, link: string) => ({
    link: relId(req.payload, LINKS, link),
    user: relId(req.payload, opts.users, user.id),
    status: want,
    confirmedAt: now,
    addedBy: by == null ? null : relId(req.payload, opts.users, by),
    ...(approve ? { approvedBy: relId(req.payload, opts.users, by), approvedAt: now } : {}),
  })
  const joined: HatsUser[] = existing ? [account] : [other, account]
  let link = existing
  try {
    await serial(req, () =>
      asPlugin(req, async () => {
        if (!link) {
          link = String((await req.payload.create({ collection: LINKS as never, data: { requestedBy: relId(req.payload, opts.users, w), label: `Started by ${labelOf(other)}` } as never, overrideAccess: true, req })).id)
          made.link = link
        }
        for (const u of joined) made.rows.push(String((await req.payload.create({ collection: MEMBERS as never, data: rowData(u, link) as never, overrideAccess: true, req })).id))
        // Checked again after the writes: an account deleted meanwhile, or another call filling the same set, undoes this one.
        if (!(await loadUser(req, a)) || !(await loadUser(req, w))) refuse('notAccount', MESSAGES.notAccount)
        if ((await members(req, link)).length > opts.maxLinked) refuse('setFull', setFullMessage(opts))
        if (approve) {
          const approved = await req.payload.count({ collection: MEMBERS as never, where: { and: [{ link: { equals: link } }, { status: { equals: 'approved' } }] }, overrideAccess: true, req })
          if (approved.totalDocs > opts.maxLinked) refuse('setFull', setFullMessage(opts))
        }
        // Open invitations to either account are released, as an account delete empties them: each account's one
        // invitation place is free again, and a later confirmation would be refused by the one-set rule anyway.
        for (const u of [account, other])
          await changeWhere(req.payload, {
            collection: REQUESTS as never,
            where: { or: [{ account: { equals: relId(req.payload, opts.users, u.id) } }, { holds: { equals: `account:${String(u.id)}` } }] },
            data: { account: null, holds: `none:${newToken()}`, tokenHash: null } as never,
            overrideAccess: true,
            req,
          })
      }),
    )
  } catch (error) {
    // Undo what this call wrote. A refusal found after the writes keeps its reason; a database error is `failed`,
    // unless the account turns out to be in another set now (two calls raced for it and the unique index refused one).
    let undone = true
    await undo(req, made).catch(() => {
      undone = false
      req.payload.logger.warn({ msg: 'Hats: server link clean-up skipped; some rows may remain' })
    })
    if (!undone) return refusal('failed', MESSAGES.failed)
    if (error instanceof Refused) throw error
    const raced = await Promise.all([membershipOf(req, a), membershipOf(req, w)]).catch(() => null)
    if (raced && raced.some((m, i) => m && (i === 0 || (existing ? idOf(m.link) !== existing : true)))) refuse('otherSet', MESSAGES.otherSet)
    throw error
  }

  // The rows are written by now, so a handler that fails or hangs can't undo or block them.
  if (made.link) await fire(req, { type: 'link-requested', req, link: made.link, by: w, account: a, source: 'server' })
  for (const u of joined) await fire(req, { type: 'link-confirmed', payload: req.payload, link: link!, account: String(u.id), source: 'server' })
  if (approve) for (const u of joined) await fire(req, { type: 'link-approved', req, link: link!, account: String(u.id), by: String(by), source: 'server' })
  return { ok: true, link: relId(req.payload, LINKS, link!)!, rows: await rowsOf(req, [account, other]), already: false }
}

async function approveCore(req: PayloadRequest, input: ApproveInput): Promise<LinkResult> {
  const opts = hatsOptions(req.payload)
  await gate(req, opts)
  const account = await accountFor(req, opts, input.account)
  // Who approves is checked before anything about the row, so a caller who can't approve learns nothing from the answer.
  const notYou = await approvalRefusal(req, opts, { link: null, approving: 0 })
  if (notYou) refuse(notYou.reason, notYou.message)
  const row = (await membershipOf(req, String(account.id))) as unknown as Row | null
  if (!row) refuse('notConfirmed', MESSAGES.notConfirmed)
  const link = relId(req.payload, LINKS, idOf(row!.link))!
  if (row!.status === 'approved') return { ok: true, link, rows: await rowsOf(req, [account]), already: true }
  if (row!.status !== 'confirmed') refuse('notConfirmed', MESSAGES.notConfirmed)
  await approveRow(req, opts, row!)
  return { ok: true, link, rows: await rowsOf(req, [account]), already: false }
}

/**
 * Link two accounts from the site's own server code, for a flow where both people already agreed. It runs the
 * plugin's own checks every time and has no option that loosens one. Joins `req`'s transaction when there is one;
 * without one, it writes in order and undoes its own rows on failure. Never throws for a refusal.
 */
export const linkAccounts = (req: PayloadRequest, input: LinkInput): Promise<LinkResult> =>
  settle(req, 'server link', () => linkCore(req, { account: input?.account, with: input?.with, approve: input?.approve } as LinkInput))

/** Approve a confirmed account's row as the approver signed in on `req`, under the admin form's rule. Never throws for a refusal. */
export const approveLink = (req: PayloadRequest, input: ApproveInput): Promise<LinkResult> => settle(req, 'server approval', () => approveCore(req, { account: input?.account } as ApproveInput))

/** A rule a set breaks. Sets the plugin wrote itself never break these; rows written by hand may. */
export type LinkProblem =
  /** More member rows, of any status, than `maxLinked`. */
  | 'overFull'
  /** Fewer than two member rows: a set of one isn't a link. */
  | 'alone'
  /** An approved row with no approver recorded. */
  | 'noApprover'
  /** An approved row whose approver is a member of the same set. */
  | 'selfApproved'
  /** A confirmed or approved row that still holds a confirmation token. */
  | 'liveToken'
  /** A row with no account, or whose account doesn't exist. */
  | 'missingAccount'
  /** Member rows that point at a set that doesn't exist. */
  | 'missingSet'

export type LinkCheck = { link: string | number; problems: LinkProblem[]; rows: Array<string | number> }

/**
 * Lists the sets that break the plugin's rules, for rows written outside it (through the database adapter, say). It
 * only reads and changes nothing: what to do about a set is the site's call. Results hold ids only.
 */
export async function checkLinks(payloadOrReq: Payload | PayloadRequest): Promise<LinkCheck[]> {
  const isReq = 'payload' in payloadOrReq && (payloadOrReq as PayloadRequest).payload != null
  const payload = isReq ? (payloadOrReq as PayloadRequest).payload : (payloadOrReq as Payload)
  const req = isReq ? (payloadOrReq as PayloadRequest) : undefined
  const opts = hatsOptions(payload)
  const read = { depth: 0, overrideAccess: true, pagination: false, limit: 0, req } as const
  const sets = (await payload.find({ collection: LINKS as never, ...read })).docs as unknown as { id: string | number }[]
  const rows = (await payload.find({ collection: MEMBERS as never, showHiddenFields: true, ...read })).docs as unknown as (Row & { tokenHash?: string | null; approvedBy?: unknown })[]
  const userIds = [...new Set(rows.filter((r) => r.user != null).map((r) => idOf(r.user)))]
  const known = new Set<string>()
  for (let i = 0; i < userIds.length; i += 100) {
    const batch = userIds.slice(i, i + 100).map((id) => relId(payload, opts.users, id))
    const found = await payload.find({ collection: opts.users as never, where: { id: { in: batch } }, ...read })
    for (const u of found.docs as unknown as { id: unknown }[]) known.add(idOf(u.id))
  }
  const byLink = new Map<string, typeof rows>()
  for (const r of rows) {
    const k = idOf(r.link)
    byLink.set(k, [...(byLink.get(k) ?? []), r])
  }
  const setIds = new Map(sets.map((s) => [idOf(s.id), s.id] as const))
  const out: LinkCheck[] = []
  for (const key of new Set([...setIds.keys(), ...byLink.keys()])) {
    const mine = byLink.get(key) ?? []
    const people = new Set(mine.filter((r) => r.user != null).map((r) => idOf(r.user)))
    const problems = new Set<LinkProblem>()
    if (!setIds.has(key)) problems.add('missingSet')
    if (mine.length > opts.maxLinked) problems.add('overFull')
    if (mine.length < 2) problems.add('alone')
    for (const r of mine) {
      if (r.user == null || !known.has(idOf(r.user))) problems.add('missingAccount')
      if (r.status === 'approved' && r.approvedBy == null) problems.add('noApprover')
      if (r.status === 'approved' && r.approvedBy != null && people.has(idOf(r.approvedBy))) problems.add('selfApproved')
      if (r.status !== 'requested' && r.tokenHash) problems.add('liveToken')
    }
    if (problems.size) out.push({ link: setIds.get(key) ?? relId(payload, LINKS, key)!, problems: [...problems], rows: mine.map((r) => r.id) })
  }
  return out
}
