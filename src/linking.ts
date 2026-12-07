import { commitTransaction, createLocalReq, initTransaction, killTransaction, type Payload, type PayloadRequest } from 'payload'

import { exactlyTrue } from './access.js'
import { asPlugin, AuditFailed, DISSOLVING, hatsOptions, idOf, relId, removeWhere, restoreTransaction, tell, unmarked, withMark, writeAudit } from './state.js'
import { LINKS, MEMBERS, type HatsUser, type Refusal, type ResolvedHatsOptions } from './types.js'

export type MemberRow = { id: string | number; link: unknown; user: unknown; status: string; confirmedAt?: string | null; approvedAt?: string | null; approvedBy?: unknown }

/** Every row of a set, read fresh. */
export async function rowsOf(payload: Payload, link: string, req?: PayloadRequest) {
  const { docs } = await payload.find({ collection: MEMBERS as never, where: { link: { equals: link } }, limit: 0, depth: 0, overrideAccess: true, pagination: false, req })
  return docs as unknown as MemberRow[]
}

/** The one row an account has, in whatever set and state, or null. */
export async function rowOf(payload: Payload, userId: string, req?: PayloadRequest) {
  const { docs } = await payload.find({ collection: MEMBERS as never, where: { user: { equals: userId } }, limit: 1, depth: 0, overrideAccess: true, pagination: false, req })
  const row = (docs[0] as unknown as MemberRow | undefined) ?? null
  // Only a row for exactly this account: on MongoDB the text "null" can match a row whose account was cleared.
  return row && row.user != null && idOf(row.user) === userId ? row : null
}

export const loadAccount = async (payload: Payload, id: string, req?: PayloadRequest) =>
  (await payload.findByID({ collection: hatsOptions(payload).users as never, id, depth: 0, overrideAccess: true, showHiddenFields: true, disableErrors: true, req })) as HatsUser | null

/** Whether `v` is an account id written the one way the users collection writes its ids. */
export function exactId(payload: Payload, opts: ResolvedHatsOptions, v: unknown): v is string | number {
  if (typeof v !== 'string' && typeof v !== 'number') return false
  const s = String(v)
  const type = (payload.collections as Record<string, { customIDType?: string } | undefined>)[opts.users]?.customIDType ?? payload.db.defaultIDType
  if (type === 'number') return /^(0|-?[1-9]\d{0,15})$/.test(s) && Number.isSafeInteger(Number(s))
  return typeof v === 'string' && s.length > 0 && s.length <= 256 && s.trim() === s
}

/**
 * The host's word on whether an account is disabled. Only an exact `false` is `no` and only an exact `true` is `yes`.
 * A throw or any other answer is `unclear`, which every caller that would let something through reads as disabled.
 * Without `disable.isDisabled` no account is disabled as far as the plugin knows.
 */
export async function disabledState(opts: ResolvedHatsOptions, req: PayloadRequest | undefined, user: HatsUser): Promise<'no' | 'yes' | 'unclear'> {
  const read = opts.disable?.isDisabled
  if (typeof read !== 'function') return 'no'
  try {
    const answer = await unmarked(req, () => read(user))
    return answer === false ? 'no' : answer === true ? 'yes' : 'unclear'
  } catch {
    return 'unclear'
  }
}

/** Whether the host lets this account be in a set. Only an exact `true` from `canBeLinked` allows it; without the hook every account may. */
export async function mayBeLinked(opts: ResolvedHatsOptions, req: PayloadRequest, user: HatsUser): Promise<boolean> {
  const ask = opts.canBeLinked
  if (!ask) return true
  return exactlyTrue(() => unmarked(req, () => ask({ req, user })))
}

const WORDS = {
  sameAccount: [400, 'An account can’t be linked with itself.'],
  alreadyLinked: [409, 'One of those accounts is already in another linked set.'],
  disabled: [403, 'A disabled account can’t be linked.'],
  notLinkable: [403, 'One of those accounts can’t be linked.'],
} as const
export type LinkRefusalReason = keyof typeof WORDS | 'setFull'
export type LinkCheck = { ok: true } | (Refusal & { reason: LinkRefusalReason })

/**
 * The one check every way of linking runs: a link request, each confirmation, an approval and `linkTrusted`. It has no
 * option that skips a part, so the paths can't drift.
 *
 * `set` is the set the accounts would share (null when it doesn't exist yet). `members` already have a row in it.
 * `joining` would get one. `slots` counts accounts that would join but aren't known yet. In order:
 *   1. no account twice (`sameAccount`);
 *   2. one set per account: a member's row is in `set`, and a joining account has no row anywhere (`alreadyLinked`);
 *   3. no account the host calls disabled, or can't answer for (`disabled`);
 *   4. every account passes `canBeLinked` (`notLinkable`);
 *   5. the set stays within `maxLinked` (`setFull`). `count: 'rows'` counts every row, `'approved'` only approved ones.
 */
export async function checkLink(
  payload: Payload,
  opts: ResolvedHatsOptions,
  args: { req: PayloadRequest; set: string | null; members: HatsUser[]; joining: HatsUser[]; slots?: number; count?: 'rows' | 'approved' },
): Promise<LinkCheck> {
  const { req, set } = args
  const no = (reason: keyof typeof WORDS): LinkCheck => ({ ok: false, reason, status: WORDS[reason][0], message: WORDS[reason][1] })
  const all = [...args.members, ...args.joining]
  const ids = all.map((a) => String(a.id))
  if (new Set(ids).size !== ids.length) return no('sameAccount')
  for (const m of args.members) {
    const row = await rowOf(payload, String(m.id), req)
    if (!row || set === null || idOf(row.link) !== set) return no('alreadyLinked')
  }
  for (const j of args.joining) if (await rowOf(payload, String(j.id), req)) return no('alreadyLinked')
  for (const a of all) if ((await disabledState(opts, req, a)) !== 'no') return no('disabled')
  for (const a of all) if (!(await mayBeLinked(opts, req, a))) return no('notLinkable')
  const rows = set === null ? [] : await rowsOf(payload, set, req)
  const others = rows.filter((r) => !ids.includes(idOf(r.user)) && (args.count !== 'approved' || r.status === 'approved')).length
  if (others + ids.length + (args.slots ?? 0) > opts.maxLinked) return { ok: false, reason: 'setFull', status: 400, message: `A set can hold at most ${opts.maxLinked} accounts.` }
  return { ok: true }
}

/**
 * Whether a set holds more rows than `maxLinked` right now. Read after a write that added rows: two writers that both
 * passed `checkLink` a moment apart each see the other's rows here, and each takes its own back.
 */
export const overFull = async (payload: Payload, opts: ResolvedHatsOptions, set: string, req?: PayloadRequest) => (await rowsOf(payload, set, req)).length > opts.maxLinked

/**
 * Whether a set is still there after a write into it: its record exists and, when `member` is given, that account
 * still has its row in it. A set dissolved, or left by the account the link hangs on, while a link was being written
 * makes this false, and the writer takes its own rows back.
 */
export async function setStands(payload: Payload, set: string, member: string | null, req?: PayloadRequest) {
  const doc = await payload.findByID({ collection: LINKS as never, id: set, depth: 0, overrideAccess: true, disableErrors: true, req })
  if (!doc) return false
  if (member === null) return true
  const row = await rowOf(payload, member, req)
  return Boolean(row && idOf(row.link) === set)
}

/** Thrown by `linkTrusted` when it refuses. `reason` is stable; the message is for logs, never for people. */
export class HatsRefusal extends Error {
  readonly reason: string
  readonly status: number
  constructor(reason: string, status: number, message: string) {
    super(message)
    this.name = 'HatsRefusal'
    this.reason = reason
    this.status = status
  }
}

export type LinkTrustedInput = {
  /** Two or more account ids, exactly as the users collection writes them. */
  accounts: (string | number)[]
  /** The account that vetted these accounts, or null when the host itself did. Recorded on the rows and in the event. */
  by: string | number | null
  /** Pass the request the host is already working on, so the writes join its transaction. */
  req?: PayloadRequest
}
export type LinkTrustedResult = { ok: true; set: string; accounts: string[] }

const OVER = Symbol('over maxLinked after the write')
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Links accounts the host has already vetted, as approved, without the confirmation emails or an approver. Server
 * code only: the plugin registers no endpoint for it, and a host that wraps it in a route owns that route's access.
 *
 * It runs `checkLink`, the same check a link request, a confirmation and an approval run, and has no option that
 * skips it: different accounts, none in another set, none disabled, each passing `canBeLinked`, and the set within
 * `maxLinked`. Accounts already in one set together keep that set, and the others join it; rows still waiting there
 * become approved. A refusal is thrown as a `HatsRefusal` (`tooFew`, `unknownAccount`, `sameAccount`,
 * `alreadyLinked`, `disabled`, `notLinkable`, `setFull`, `auditFailed` when the host's `audit` hook didn't take an
 * entry, or `failed` when a write didn't go through), and nothing is
 * left changed: with a transaction the writes are rolled back, and without one the rows this call made are removed.
 */
export async function linkTrusted(payload: Payload, input: LinkTrustedInput): Promise<LinkTrustedResult> {
  const opts = hatsOptions(payload)
  const req = input?.req ?? (await createLocalReq({}, payload))
  const list: unknown[] = Array.isArray(input?.accounts) ? input.accounts : []
  if (list.length < 2) throw new HatsRefusal('tooFew', 400, 'Hats: linkTrusted needs at least two accounts.')
  const unknown = () => new HatsRefusal('unknownAccount', 404, 'Hats: linkTrusted was given an id that is no account.')
  if (!list.every((a) => exactId(payload, opts, a))) throw unknown()
  const ids = list.map(String)
  if (new Set(ids).size !== ids.length) throw new HatsRefusal('sameAccount', 400, 'Hats: linkTrusted was given the same account twice.')
  if (input.by !== null && !exactId(payload, opts, input.by)) throw unknown()
  const by = input.by === null ? null : String(input.by)
  const vetter = by === null ? null : await loadAccount(payload, by, req)
  if (by !== null && !vetter) throw unknown()
  const users: HatsUser[] = []
  for (const id of ids) {
    const u = await loadAccount(payload, id, req)
    if (!u) throw unknown()
    users.push(u)
  }

  /** A fresh read of where every account stands, and the shared check on it. */
  const plan = async () => {
    const rows = new Map<string, MemberRow>()
    for (const id of ids) {
      const row = await rowOf(payload, id, req)
      if (row) rows.set(id, row)
    }
    const sets = new Set([...rows.values()].map((r) => idOf(r.link)))
    if (sets.size > 1) throw new HatsRefusal('alreadyLinked', WORDS.alreadyLinked[0], 'Hats: those accounts are in different linked sets.')
    const set = sets.size ? [...sets][0]! : null
    const check = await checkLink(payload, opts, { req, set, members: users.filter((u) => rows.has(String(u.id))), joining: users.filter((u) => !rows.has(String(u.id))) })
    if (!check.ok) throw new HatsRefusal(check.reason, check.status, `Hats: linkTrusted refused (${check.reason}).`)
    return { set, rows }
  }

  for (let attempt = 0; ; attempt++) {
    const { set, rows } = await plan()
    const before = req.transactionID
    const started = await initTransaction(req)
    const undo: (() => Promise<unknown>)[] = []
    try {
      const now = new Date().toISOString()
      const byRel = by === null ? null : relId(payload, opts.users, by)
      const link = await asPlugin(req, async () => {
        let link = set
        if (link === null) {
          const made = await payload.create({ collection: LINKS as never, data: { requestedBy: byRel, label: vetter ? `Linked by ${String(vetter.email ?? vetter.id)}` : 'Linked by the site' } as never, overrideAccess: true, req })
          link = String(made.id)
          const id = link
          undo.push(() => removeWhere(payload, { collection: LINKS as never, where: { id: { equals: id } }, overrideAccess: true, req }))
        } else {
          // Touching the set's own record makes two transactions that change one set collide, so only one commits.
          await payload.db.updateOne({ collection: LINKS, id: relId(payload, LINKS, link)!, data: { updatedAt: now }, req, returning: false })
        }
        for (const u of users) {
          const row = rows.get(String(u.id))
          if (!row) {
            const made = await payload.create({
              collection: MEMBERS as never,
              data: { link: relId(payload, LINKS, link), user: relId(payload, opts.users, u.id), status: 'approved', addedBy: byRel, confirmedAt: now, approvedBy: byRel, approvedAt: now } as never,
              overrideAccess: true,
              req,
            })
            undo.push(() => removeWhere(payload, { collection: MEMBERS as never, where: { id: { equals: made.id } }, overrideAccess: true, req }))
          } else if (row.status !== 'approved') {
            await payload.update({ collection: MEMBERS as never, id: row.id, data: { status: 'approved', confirmedAt: row.confirmedAt ?? now, approvedBy: byRel, approvedAt: now, tokenHash: null, tokenExpires: null } as never, overrideAccess: true, req })
            undo.push(() => payload.update({ collection: MEMBERS as never, id: row.id, data: { status: row.status, confirmedAt: row.confirmedAt ?? null, approvedBy: null, approvedAt: null } as never, overrideAccess: true, req }))
          }
        }
        return link
      })
      if (await overFull(payload, opts, link, req)) throw OVER
      // The set was dissolved while this was being written: the next round reads again and starts from what is true now.
      if (!(await setStands(payload, link, null, req))) throw new Error('Hats: the set was dissolved while a trusted link was being written')
      await writeAudit(payload, req, ids.map((account) => ({ action: 'linked-trusted' as const, actor: by, account, via: null, hat: null, reason: null })))
      if (started) await commitTransaction(req)
      await tell(payload, req, { type: 'linked-trusted', payload, link, accounts: ids, by })
      return { ok: true, set: link, accounts: ids }
    } catch (error) {
      if (started) await killTransaction(req)
      else
        await withMark(req, DISSOLVING, () =>
          asPlugin(req, async () => {
            for (const step of undo.reverse()) await step()
          }),
        ).catch((err) => payload.logger.warn({ err }, 'Hats: a trusted link that failed left rows behind'))
      if (error === OVER) throw new HatsRefusal('setFull', 400, 'Hats: linkTrusted refused (setFull).')
      if (error instanceof AuditFailed) throw new HatsRefusal('auditFailed', 500, 'Hats: linkTrusted was not recorded by the audit hook, so nothing was linked.')
      if (error instanceof HatsRefusal) throw error
      // A write was refused, most often because someone linked one of these accounts a moment ago. The next round
      // reads everything again, so the answer names what is true now.
      if (attempt >= 2) {
        payload.logger.warn({ err: error }, 'Hats: a trusted link was not written')
        throw new HatsRefusal('failed', 500, 'Hats: linkTrusted could not write the link.')
      }
      await sleep(25 * (attempt + 1))
    } finally {
      restoreTransaction(req, before)
    }
  }
}

export type LinkedSet = { link: string | null; rows: { account: string; status: string }[]; members: string[]; approved: string[] }

/**
 * A read-only, trusted look at an account's linked set, for server code: every row with its status, the accounts in
 * it, and the approved ones. It checks nobody's access, so a host that puts it behind a route owns that route. An id
 * that isn't written exactly as an account's id, or an account in no set, answers an empty set.
 */
export async function getLinkedSet(payload: Payload, accountId: string | number, options: { req?: PayloadRequest } = {}): Promise<LinkedSet> {
  const none: LinkedSet = { link: null, rows: [], members: [], approved: [] }
  if (!exactId(payload, hatsOptions(payload), accountId)) return none
  const mine = await rowOf(payload, String(accountId), options.req)
  if (!mine) return none
  const link = idOf(mine.link)
  const rows = (await rowsOf(payload, link, options.req)).filter((r) => r.user != null).map((r) => ({ account: idOf(r.user), status: r.status }))
  return { link, rows, members: rows.map((r) => r.account), approved: rows.filter((r) => r.status === 'approved').map((r) => r.account) }
}
