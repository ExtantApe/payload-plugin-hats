import type { Payload, PayloadRequest } from 'payload'

import { blockedBy, CANT_CHECK } from './access.js'
import { approvalRefusal } from './approval.js'
import { checkLink } from './linking.js'
import { exactId, labelOf, loadUser, members, membershipOf } from './endpoints.js'
import { asPlugin, DISSOLVING, hatsOptions, idOf, newToken, relId, removeWhere, restoreTransaction, serial, tell, withMark } from './state.js'
import { LINKS, MEMBERS, REQUESTS, type HatsEvent, type HatsUser, type ResolvedHatsOptions } from './types.js'

/** Why `linkAccounts` or `approveLink` refused. Each comes with a fixed status; see the README for the table. */
export type LinkReason = 'linkingOff' | 'blocked' | 'notAccount' | 'sameAccount' | 'otherSet' | 'setFull' | 'notApprover' | 'ownSet' | 'notConfirmed' | 'disabled' | 'notLinkable' | 'failed'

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
const STATUS: Record<LinkReason, number> = { linkingOff: 409, blocked: 409, notAccount: 404, sameAccount: 400, otherSet: 409, setFull: 409, notApprover: 403, ownSet: 403, notConfirmed: 409, disabled: 403, notLinkable: 403, failed: 500 }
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
  /** The site's `blocked` check failed or gave an answer that isn't a reason: the link version of the switch's wording. */
  cantCheck: 'Linking isn’t available right now. Try again later.',
  /** `req.transactionID` names a transaction the database adapter no longer has open. */
  txGone: 'The request’s transaction has already ended, so nothing was linked. Start a new transaction and try again.',
  /** A database error during the call made Payload end the request's transaction. */
  txEnded: 'Linking didn’t work, and the database ended the request’s transaction, so every earlier write in it was rolled back too.',
  /** The call's rows are gone, but an invitation it released couldn't be put back. */
  inviteLost: 'Linking didn’t work and nothing is linked, but an open invitation to one of these accounts was canceled and has to be sent again.',
  /** Removing the call's own rows failed too, so they may still stand. */
  undoFailed: 'Linking didn’t work, and undoing it didn’t finish either, so these accounts may still be linked. Check them before trying again.',
}
const setFullMessage = (opts: ResolvedHatsOptions) => `A set can hold at most ${opts.maxLinked} accounts.`
/**
 * The shared `checkLink` (the one the endpoints and `linkTrusted` run), turned into this file's refusals, so a server
 * link or approval can't get past `canBeLinked` or `disable.isDisabled` that a person's own request would meet.
 */
async function sharedCheck(req: PayloadRequest, opts: ResolvedHatsOptions, args: Parameters<typeof checkLink>[2]) {
  const check = await checkLink(req.payload, opts, args)
  if (check.ok) return
  const reason: LinkReason = check.reason === 'alreadyLinked' ? 'otherSet' : check.reason
  refuse(reason, reason === 'setFull' ? setFullMessage(opts) : check.message)
}
const RANK: Record<LinkRowStatus, number> = { requested: 0, confirmed: 1, approved: 2 }

/** Runs a server link, turning every refusal and every unexpected error into a result. Never throws. */
async function settle(req: PayloadRequest, what: string, fn: () => Promise<LinkResult>): Promise<LinkResult> {
  const arrived = req.transactionID
  try {
    return await settleIn(req, what, fn)
  } finally {
    restoreTransaction(req, arrived)
  }
}

async function settleIn(req: PayloadRequest, what: string, fn: () => Promise<LinkResult>): Promise<LinkResult> {
  let before: TxState = 'none'
  let result: LinkResult
  try {
    before = await txState(req)
    // A transaction rolled back already, or one that never started: anything written now would land outside it, so
    // nothing is.
    if (before === 'gone') return refusal('failed', MESSAGES.txGone)
    // A transaction id still in a promise is replaced by the id it gave, as Payload does once a transaction it
    // starts is open, so every read and write in the call sees the same transaction.
    const raw = (req as { transactionID?: unknown }).transactionID
    // `instanceof Promise` is the check Payload's own initTransaction uses. A promise from another realm fails it and
    // stays as it is, and the open-transaction check (txState) finds no such transaction and refuses it: it fails closed.
    if (raw instanceof Promise) (req as { transactionID?: unknown }).transactionID = await raw
    result = await fn()
  } catch (error) {
    if (error instanceof Refused) result = error.result
    else {
      req.payload?.logger?.warn({ msg: `Hats: ${what} failed after an unexpected error` })
      result = refusal('failed', MESSAGES.failed)
    }
  }
  // Payload aborts a transaction on a database error inside it and clears `req.transactionID`, taking the host's
  // earlier writes with it. The answer says so, so the host doesn't carry on as if its own writes still stood.
  if (!result.ok && result.reason === 'failed' && before === 'live' && (await txState(req).catch(() => 'gone' as const)) !== 'live') {
    req.payload?.logger?.warn({ msg: `Hats: ${what} failed and the request's transaction was ended` })
    return refusal('failed', MESSAGES.txEnded)
  }
  return result
}

type TxState = 'none' | 'live' | 'gone' | 'unknown'

/**
 * Whether the transaction `req` names is still open. Payload's adapters keep their open transactions in
 * `payload.db.sessions` by id and drop one at commit or rollback, then write with no transaction for an id they don't
 * hold. An adapter without that list can't be checked (`unknown`), and the call goes ahead as before.
 */
async function txState(req: PayloadRequest): Promise<TxState> {
  const raw = (req as { transactionID?: unknown }).transactionID
  // Payload sets a promise here while a transaction is starting. One that rejected never started: nothing can join it.
  let id: unknown = raw
  // Same check as Payload's initTransaction. A promise it misses (another realm) isn't a string or number, so it is
  // never found among the open transactions and the call is refused: it fails closed.
  if (raw instanceof Promise) {
    try {
      id = await raw
    } catch {
      return 'gone'
    }
  }
  if (id == null || id === '') return 'none'
  const sessions = (req.payload?.db as { sessions?: unknown } | undefined)?.sessions
  if (!sessions || typeof sessions !== 'object') return 'unknown'
  const session = (sessions as Record<string, { inTransaction?: () => boolean } | undefined>)[String(id)]
  if (!session) return 'gone'
  if (typeof session.inTransaction === 'function' && !session.inTransaction()) return 'gone'
  return 'live'
}

/** Refuses when the request had an open transaction and it has ended since, so no row is written outside it. */
async function stillOpen(req: PayloadRequest, had: TxState) {
  if (had === 'live' && (await txState(req)) !== 'live') refuse('failed', MESSAGES.txEnded)
}

/** Linking on, and the site's `blocked` allowing it, read exactly as the endpoints read them. */
async function gate(req: PayloadRequest, opts: ResolvedHatsOptions) {
  if (!opts.canApproveLinks) refuse('linkingOff', MESSAGES.linkingOff)
  if (opts.blocked) {
    const ask = opts.blocked
    const why = await blockedBy(() => ask(req, { action: 'link' }))
    if (why !== null) refuse('blocked', why === CANT_CHECK ? MESSAGES.cantCheck : why)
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

type Made = { link?: string; rows: string[]; released: Array<{ id: string; data: Record<string, unknown> }> }

/**
 * Removes the rows and set a call made, under the dissolving mark so the set isn't dissolved part way, then puts back
 * any invitation it released. Rows go first, so a call that answers `failed` never leaves a link standing because an
 * invitation couldn't be restored. Answers `undoFailed` when a row may still stand, `inviteLost` when the rows are gone
 * but an invitation stayed canceled, and null when everything was put back.
 */
async function undo(req: PayloadRequest, made: Made): Promise<Refusal | null> {
  try {
    await withMark(req, DISSOLVING, () =>
      asPlugin(req, async () => {
        for (const id of made.rows) await removeWhere(req.payload, { collection: MEMBERS as never, where: { id: { equals: id } }, overrideAccess: true, req })
        if (made.link) await removeWhere(req.payload, { collection: LINKS as never, where: { id: { equals: made.link } }, overrideAccess: true, req })
      }),
    )
  } catch {
    req.payload.logger.warn({ msg: 'Hats: server link clean-up didn’t finish; the new rows may remain' })
    return refusal('failed', MESSAGES.undoFailed)
  }
  let lost = 0
  // Each one is tried, so one that fails doesn't keep the rest canceled.
  for (const r of made.released) {
    try {
      await asPlugin(req, () => req.payload.update({ collection: REQUESTS as never, id: r.id, data: r.data as never, overrideAccess: true, req }))
    } catch {
      lost++
    }
  }
  if (lost) {
    req.payload.logger.warn({ msg: `Hats: server link undone, but ${lost} canceled invitation(s) couldn’t be put back` })
    return refusal('failed', MESSAGES.inviteLost)
  }
  return null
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
 * Fires a call's events side by side. Each handler is called in order, and each wait is bounded by `tell`, so a
 * handler that hangs holds the call for one bound at most, however many events there are.
 */
const fireAll = (req: PayloadRequest, events: HatsEvent[]) => Promise.all(events.map((e) => fire(req, e)))

/**
 * Approves one confirmed row as `req.user`. Shared by `approveLink` and a repeat `linkAccounts` that asks for
 * approval. The approval rule is the admin form's (`approvalRefusal`), run before the write; the count runs again
 * after it, so two approvals racing for the last place can't both stay.
 */
async function approveRow(req: PayloadRequest, opts: ResolvedHatsOptions, row: Row) {
  const link = idOf(row.link)
  const refused = await approvalRefusal(req, opts, { link, approving: 1, except: String(row.id) })
  if (refused) refuse(refused.reason, refused.message)
  const member = await loadUser(req, idOf(row.user))
  if (!member) refuse('notAccount', MESSAGES.notAccount)
  await sharedCheck(req, opts, { req, set: link, members: [member!], joining: [], count: 'approved' })
  const by = actingId(req, opts)!
  const had = await txState(req)
  await serial(req, () =>
    asPlugin(req, async () => {
      await stillOpen(req, had)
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
  const approve = input.approve === true
  // Who approves is checked before anything about the accounts, as in `approveLink`, so a caller who can't approve
  // learns nothing about them from the answer. The checks that need the set run below.
  if (approve) {
    const notYou = await approvalRefusal(req, opts, { link: null, approving: 0 })
    if (notYou) refuse(notYou.reason, notYou.message)
  }
  const account = await accountFor(req, opts, input.account)
  const other = await accountFor(req, opts, input.with)
  const a = String(account.id)
  const w = String(other.id)
  if (a === w) refuse('sameAccount', MESSAGES.sameAccount)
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
  await sharedCheck(req, opts, { req, set: existing, members: existing ? [other] : [], joining: existing ? [account] : [account, other] })
  // Rows of every status count, so a set written by hand past the limit is never added to.
  if (existing && (await members(req, existing)).length + adding > opts.maxLinked) refuse('setFull', setFullMessage(opts))
  if (approve) {
    const refused = await approvalRefusal(req, opts, { link: existing, joining: existing ? [a] : [a, w], approving: adding })
    if (refused) refuse(refused.reason, refused.message)
  }

  const by = actingId(req, opts)
  const made: Made = { rows: [], released: [] }
  const had = await txState(req)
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
        await stillOpen(req, had)
        if (!link) {
          link = String((await req.payload.create({ collection: LINKS as never, data: { requestedBy: relId(req.payload, opts.users, w), label: `Started by ${labelOf(other)}` } as never, overrideAccess: true, req })).id)
          made.link = link
        }
        for (const u of joined) made.rows.push(String((await req.payload.create({ collection: MEMBERS as never, data: rowData(u, link) as never, overrideAccess: true, req })).id))
        // Joining a set writes the set's own record. Dissolving a set deletes that record, so with transactions the
        // two can't both go through: whichever writes second gets a write conflict from the database and fails as a
        // whole. Without that write, a dissolve already under way in another request (reading the set before this
        // row existed) could commit after the checks below and leave this account alone in a set that's gone.
        if (existing) {
          const set = await req.payload.findByID({ collection: LINKS as never, id: link, depth: 0, overrideAccess: true, disableErrors: true, req })
          if (!set) refuse('failed', MESSAGES.failed)
          await req.payload.update({ collection: LINKS as never, id: link, data: {} as never, depth: 0, overrideAccess: true, req })
        }
        // Checked again after the writes: an account deleted meanwhile, or another call filling the same set, undoes this one.
        if (!(await loadUser(req, a)) || !(await loadUser(req, w))) refuse('notAccount', MESSAGES.notAccount)
        const inSet = await members(req, link)
        if (inSet.length > opts.maxLinked) refuse('setFull', setFullMessage(opts))
        // The set may have dissolved meanwhile (another account left a set of two): it must still exist and hold this
        // call's rows and at least one more, or the account would be left alone in a set that isn't there.
        const setThere = (await req.payload.count({ collection: LINKS as never, where: { id: { equals: link } }, overrideAccess: true, req })).totalDocs === 1
        if (!setThere || inSet.length < 2 || made.rows.some((id) => !inSet.some((r) => String(r.id) === id))) refuse('failed', MESSAGES.failed)
        if (approve) {
          const approved = await req.payload.count({ collection: MEMBERS as never, where: { and: [{ link: { equals: link } }, { status: { equals: 'approved' } }] }, overrideAccess: true, req })
          if (approved.totalDocs > opts.maxLinked) refuse('setFull', setFullMessage(opts))
        }
        // Open invitations to either account are released, as an account delete empties them: each account's one
        // invitation place is free again, and a later confirmation would be refused by the one-set rule anyway.
        // Each is noted before it changes, so an undo can put it back as it was.
        for (const u of [account, other]) {
          const { docs } = await req.payload.find({
            collection: REQUESTS as never,
            where: { or: [{ account: { equals: relId(req.payload, opts.users, u.id) } }, { holds: { equals: `account:${String(u.id)}` } }] },
            depth: 0,
            limit: 0,
            pagination: false,
            showHiddenFields: true,
            overrideAccess: true,
            req,
          })
          for (const d of docs as unknown as Array<{ id: unknown; account?: unknown; holds: string; tokenHash?: string | null }>) {
            const data = { account: d.account == null ? null : relId(req.payload, opts.users, d.account), holds: d.holds, tokenHash: d.tokenHash ?? null }
            await req.payload.update({ collection: REQUESTS as never, id: d.id as never, data: { account: null, holds: `none:${newToken()}`, tokenHash: null } as never, overrideAccess: true, req })
            made.released.push({ id: String(d.id), data })
          }
        }
        await stillOpen(req, had)
      }),
    )
  } catch (error) {
    // Undo what this call wrote. A refusal found after the writes keeps its reason; a database error is `failed`,
    // unless the account turns out to be in another set now (two calls raced for it and the unique index refused one).
    const cleanUp = await undo(req, made)
    if (cleanUp) return cleanUp
    if (error instanceof Refused) throw error
    const raced = await Promise.all([membershipOf(req, a), membershipOf(req, w)]).catch(() => null)
    if (raced && raced.some((m, i) => m && (i === 0 || (existing ? idOf(m.link) !== existing : true)))) refuse('otherSet', MESSAGES.otherSet)
    throw error
  }

  // The rows are written by now, so a handler that fails or hangs can't undo or block them.
  const told: HatsEvent[] = []
  if (made.link) told.push({ type: 'link-requested', req, link: made.link, by: w, account: a, source: 'server' })
  for (const u of joined) told.push({ type: 'link-confirmed', payload: req.payload, link: link!, account: String(u.id), source: 'server' })
  if (approve) for (const u of joined) told.push({ type: 'link-approved', req, link: link!, account: String(u.id), by: String(by), source: 'server' })
  await fireAll(req, told)
  return { ok: true, link: relId(req.payload, LINKS, link!)!, rows: await rowsOf(req, [account, other]), already: false }
}

async function approveCore(req: PayloadRequest, input: ApproveInput): Promise<LinkResult> {
  const opts = hatsOptions(req.payload)
  await gate(req, opts)
  // Who approves is checked before anything about the account or its row, so a caller who can't approve learns
  // nothing from the answer, not even whether the account exists.
  const notYou = await approvalRefusal(req, opts, { link: null, approving: 0 })
  if (notYou) refuse(notYou.reason, notYou.message)
  const account = await accountFor(req, opts, input.account)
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
