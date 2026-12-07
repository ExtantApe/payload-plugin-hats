import { APIError, commitTransaction, initTransaction, killTransaction, type PayloadRequest } from 'payload'

import { exactlyTrue } from './access.js'
import { actor, asResult, blockedReason, labelOf, refuse } from './endpoints.js'
import { disabledState, exactId, loadAccount, rowOf, rowsOf, type MemberRow } from './linking.js'
import { revokeSessions } from './sessions.js'
import { asPlugin, AuditFailed, COLLIDED, DISSOLVING, idOf, removeWhere, restoreTransaction, safeName, tell, unmarked, withMark, writeAudit } from './state.js'
import { LINKS, MEMBERS, type HatsUser, type Refusal, type ResolvedHatsOptions } from './types.js'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Whether the acting account may control other people's accounts: list their sets, take accounts out, dissolve a set,
 * disable. Only an exact `true` from `canControlAccounts` counts. Without the option nobody may.
 */
export async function mayControl(opts: ResolvedHatsOptions, req: PayloadRequest): Promise<boolean> {
  const ask = opts.canControlAccounts
  const user = req.user as HatsUser | null
  if (typeof ask !== 'function' || !user) return false
  return exactlyTrue(() => unmarked(req, () => ask({ req, user })))
}

/**
 * Runs one change: a fresh read, the checks, the writes and the audit entries, inside a transaction where the
 * database has them. The transaction commits only after `audit` has answered, so an entry that can't be written
 * undoes the change. `after` runs once the change is committed (events, and sweeping up rows that arrived meanwhile).
 * With `retry`, a transaction the database ended because another one changed the same rows first (two calls on one set
 * at the same moment) is run again on a fresh read, so the answer names what is true by then. Any other failure is
 * never retried: it fails the call, so a change that didn't finish is never reported as done.
 */
const collided = (error: unknown) => {
  const e = error as { code?: unknown; message?: unknown; hasErrorLabel?: (label: string) => boolean } | null
  try {
    // A plugin write that lost to another change to the same set already says so (state.ts renames the database's own error to COLLIDED).
    if (e && e.message === COLLIDED) return true
    // MongoDB's write conflict, and the serialization failure SQL databases report.
    return Boolean(e && (e.code === 112 || e.code === '40001' || e.hasErrorLabel?.('TransientTransactionError')))
  } catch {
    return false
  }
}
async function change<T>(req: PayloadRequest, retry: boolean, run: () => Promise<{ result: T; after?: () => Promise<unknown> }>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const before = req.transactionID
    const joined = Boolean(before)
    let started = false
    try {
      started = await initTransaction(req)
      const { result, after } = await run()
      if (started) await commitTransaction(req)
      await after?.()
      return result
    } catch (error) {
      if (started) await killTransaction(req)
      // A refusal carries a reason. Any other error, one of Payload's own included, is a write that didn't go through.
      if (error instanceof APIError && typeof (error.data as { reason?: unknown } | undefined)?.reason === 'string') throw error
      if (error instanceof AuditFailed) refuse('That couldn’t be recorded. Try again.', 500, 'auditFailed')
      // Only a transaction started here can be run again: one the host passed in is over once a write in it fails.
      if (!retry || !started || joined || attempt >= 2 || !collided(error)) throw error
    } finally {
      restoreTransaction(req, before)
    }
    await sleep(25 * (attempt + 1))
  }
}

export type LinkedAccount = { id: string | number; label: string; you: boolean; /** The account's row in the set, when it has one: `requested`, `confirmed` or `approved`. */ status?: string }
export type LinkedAccountsResult = { ok: true; set: string | null; accounts: LinkedAccount[]; maxLinked: number } | Refusal

/**
 * The one listing, shared by GET /api/hats/accounts and `listLinkedAccounts`. Your own set is a read that is always
 * open, so `blocked` isn't asked. Another account's set (`of`) is for a controller only, and `blocked` is asked with
 * `list` first.
 */
export const runList = (req: PayloadRequest, input: { of?: unknown } | null | undefined): Promise<LinkedAccountsResult> => asResult(req, 'a listing', () => listCore(req, input ?? {}))

async function listCore(req: PayloadRequest, input: { of?: unknown }): Promise<{ ok: true; set: string | null; accounts: LinkedAccount[]; maxLinked: number }> {
  const { opts, full } = await actor(req, 401)
  const p = req.payload
  const me = String(full.id)
  const own = input.of == null || (exactId(p, opts, input.of) && String(input.of) === me)
  let subject = full
  if (!own) {
    await blockedReason(req, opts, 'list')
    if (!(await mayControl(opts, req))) refuse('You can’t see another account’s linked accounts.', 403, 'notAllowed')
    const found = exactId(p, opts, input.of) ? await loadAccount(p, String(input.of), req) : null
    if (!found) refuse('That account doesn’t exist.', 404, 'notFound')
    subject = found!
  }
  const mine = await rowOf(p, String(subject.id), req)
  const accounts: LinkedAccount[] = []
  if (!mine) return { ok: true, set: null, accounts: [{ id: subject.id, label: labelOf(subject), you: String(subject.id) === me }], maxLinked: opts.maxLinked }
  // The account asked about comes first, then the others in the order they joined.
  const when = (r: MemberRow) => String((r as { createdAt?: unknown }).createdAt ?? '')
  const rows = (await rowsOf(p, idOf(mine.link), req)).sort((x, y) => when(x).localeCompare(when(y)) || String(x.id).localeCompare(String(y.id)))
  for (const m of [...rows.filter((r) => idOf(r.user) === String(subject.id)), ...rows.filter((r) => idOf(r.user) !== String(subject.id))]) {
    if (m.user == null) continue
    const id = idOf(m.user)
    const isSubject = id === String(subject.id)
    // A person sees themselves and the approved accounts. An account still waiting stays hidden, so a request never
    // shows whether an address has an account here. A controller sees every row, with emails for approved ones only.
    if (own && !isSubject && m.status !== 'approved') continue
    const u = isSubject ? subject : await loadAccount(p, id, req)
    if (!u) continue
    accounts.push({ id: u.id, label: m.status === 'approved' || (own && isSubject) ? labelOf(u) : String(u.id), you: id === me, status: m.status })
  }
  return { ok: true, set: idOf(mine.link), accounts, maxLinked: opts.maxLinked }
}

export type UnlinkResult = { ok: true; account: string; /** Whether the acting session ended with the unlink. */ signedOut: boolean } | Refusal

/** The one unlink, shared by POST /api/hats/unlink and `unlinkAccount`. */
export const runUnlink = (req: PayloadRequest, input: { account?: unknown } | null | undefined): Promise<UnlinkResult> => asResult(req, 'an unlink', () => unlinkCore(req, input ?? {}))

async function unlinkCore(req: PayloadRequest, input: { account?: unknown }): Promise<{ ok: true; account: string; signedOut: boolean }> {
  const { opts, full, state, person } = await actor(req, 401)
  await blockedReason(req, opts, 'unlink')
  const p = req.payload
  const me = String(full.id)
  const asked = input.account ?? me
  const notInSet = () => refuse('That account isn’t in your linked set.', 404, 'notInSet')
  // Only an id exactly as the account has it: no other spelling of a number, and nothing the database would have to
  // make sense of first.
  if (!exactId(p, opts, asked)) notInSet()
  const account = String(asked)
  return change(req, true, async () => {
    const mine = await rowOf(p, me, req)
    const theirs = account === me ? mine : await rowOf(p, account, req)
    if (account === me) {
      // Leaving is always open, whatever the account's status or the host's word on who may be linked.
      if (!mine) notInSet()
    } else {
      // Another account still waiting to confirm is hidden from the set, so it answers as if it weren't there.
      const seen = Boolean(mine && theirs && idOf(mine.link) === idOf(theirs.link) && theirs.status !== 'requested')
      // An approved account may take another out. While nobody in the set is approved yet, any account in it may.
      const member = seen && (mine!.status === 'approved' || !(await rowsOf(p, idOf(mine!.link), req)).some((r) => r.status === 'approved'))
      if (!member) {
        if (!(await mayControl(opts, req))) {
          if (seen) refuse('Only an approved account in the set can take another account out.', 403, 'notAllowed')
          notInSet()
        }
        if (!theirs) notInSet()
      }
    }
    const link = idOf(theirs!.link)
    try {
      await asPlugin(req, () => p.delete({ collection: MEMBERS as never, id: theirs!.id, overrideAccess: true, req }))
    } catch (error) {
      // The row went between the read and the delete: someone else took the account out a moment ago. Payload
      // answers that with a 404, or, when the row goes after it was found, with a TypeError from reading a row that
      // came back empty. Any other error is a write that failed, and fails the call.
      const gone = (error instanceof APIError && error.status === 404) || error instanceof TypeError
      if (gone && !(await rowOf(p, account, req))) notInSet()
      throw error
    }
    await writeAudit(p, req, [{ action: 'unlinked', actor: me, account, via: state.via, hat: state.hat, reason: null }])
    return {
      // If this session was switched in through the account just removed, it ended with the unlink.
      result: { ok: true as const, account, signedOut: account === me ? person !== me : person === account },
      after: () => tell(p, req, { type: 'unlinked', payload: p, link, account, by: me }),
    }
  })
}

/**
 * Removes every row of a set, then the set. Rows go one at a time under the dissolving mark, so each row's own
 * clean-up ends the sessions switched through it without trying to dissolve the set again.
 */
async function removeSet(req: PayloadRequest, link: string): Promise<MemberRow[]> {
  const p = req.payload
  const gone: MemberRow[] = []
  await withMark(req, DISSOLVING, () =>
    asPlugin(req, async () => {
      for (const r of await rowsOf(p, link, req)) {
        const { docs } = await removeWhere(p, { collection: MEMBERS as never, where: { id: { equals: r.id } }, overrideAccess: true, req })
        if (docs.length) gone.push(r)
      }
      await removeWhere(p, { collection: LINKS as never, where: { id: { equals: link } }, overrideAccess: true, req })
    }),
  )
  await revokeSessions(p, { link: { equals: link } }, 'set dissolved', req)
  return gone
}

/**
 * After a set is gone for good: a confirmation or a trusted link that read the set a moment before can still have
 * written a row into it. Such a row is removed here, once the dissolve is committed, so no account is left in a set
 * that doesn't exist. (The other side checks too: a link that finds its set gone takes its own rows back.)
 */
async function sweepSet(req: PayloadRequest, link: string): Promise<MemberRow[]> {
  const p = req.payload
  const gone: MemberRow[] = []
  try {
    await withMark(req, DISSOLVING, () =>
      asPlugin(req, async () => {
        for (const r of await rowsOf(p, link, req)) {
          await removeWhere(p, { collection: MEMBERS as never, where: { id: { equals: r.id } }, overrideAccess: true, req })
          gone.push(r)
        }
      }),
    )
  } catch (err) {
    p.logger.warn({ err }, 'Hats: rows that arrived while a set was dissolving were not removed')
  }
  return gone
}

export type DecoupleResult = { ok: true; /** The accounts taken out, as the caller may see them. */ unlinked: string[]; /** Whether the acting session ended with the set. */ signedOut: boolean } | Refusal

/** The one decouple, shared by POST /api/hats/decouple and `decouple`. */
export const runDecouple = (req: PayloadRequest, input: { account?: unknown } | null | undefined): Promise<DecoupleResult> => asResult(req, 'a decouple', () => decoupleCore(req, input ?? {}))

async function decoupleCore(req: PayloadRequest, input: { account?: unknown }): Promise<{ ok: true; unlinked: string[]; signedOut: boolean }> {
  const { opts, full, state } = await actor(req, 401)
  await blockedReason(req, opts, 'decouple')
  const p = req.payload
  const me = String(full.id)
  const asked = input.account ?? me
  const notInSet = () => refuse('That account isn’t in a linked set.', 404, 'notInSet')
  if (!exactId(p, opts, asked)) notInSet()
  const account = String(asked)
  return change(req, true, async () => {
    const mine = await rowOf(p, me, req)
    const theirs = account === me ? mine : await rowOf(p, account, req)
    // The same view as unlinking: another account still waiting to confirm answers as if it weren't there.
    const seen = Boolean(mine && theirs && idOf(mine.link) === idOf(theirs.link) && (account === me || theirs.status !== 'requested'))
    let controller = false
    if (!(seen && mine!.status === 'approved')) {
      controller = await mayControl(opts, req)
      if (!controller) {
        if (seen) refuse('Only an approved account in the set can unlink every account.', 403, 'notAllowed')
        notInSet()
      }
      if (!theirs) notInSet()
    }
    const link = idOf(theirs!.link)
    const gone = await removeSet(req, link)
    // Someone else dissolved it a moment ago: there was nothing left for this call to take apart.
    if (!gone.length) notInSet()
    const accounts = gone.filter((r) => r.user != null).map((r) => idOf(r.user))
    await writeAudit(p, req, accounts.map((a) => ({ action: 'decoupled' as const, actor: me, account: a, via: state.via, hat: state.hat, reason: null })))
    return {
      result: {
        ok: true as const,
        unlinked: gone.filter((r) => r.user != null && (controller || r.status !== 'requested' || idOf(r.user) === me)).map((r) => idOf(r.user)),
        signedOut: state.link === link,
      },
      after: async () => {
        await sweepSet(req, link)
        await tell(p, req, { type: 'decoupled', payload: p, link, accounts, by: me })
      },
    }
  })
}

export type DisableInput = {
  /** The account to disable, exactly as the users collection writes its id. */
  account: string | number
  /** Exactly `true` also unlinks: the one account for `disableAccount`, the whole set for `disableAll`. */
  decouple?: boolean
  /** Why, in the host's own words. Passed to `disable.apply` and to `audit`. */
  reason?: string
  /** Run every check and answer what would happen, without writing anything or calling `apply` or `audit`. */
  dryRun?: boolean
}
export type DisableResult = { ok: true; /** Accounts this call disabled (or would, on a dry run). */ disabled: string[]; /** Accounts that were disabled already. */ skipped: string[]; /** Accounts taken out of their set. */ unlinked: string[] } | Refusal

/** The one disable, shared by `disableAccount` and `disableAll`. No endpoint reaches it: the host calls it from its own route. */
export const runDisable = (req: PayloadRequest, input: DisableInput | null | undefined, all: boolean): Promise<DisableResult> =>
  asResult(req, 'a disable', () => disableCore(req, (input ?? {}) as Partial<DisableInput>, all))

async function disableCore(req: PayloadRequest, input: Partial<DisableInput>, all: boolean): Promise<{ ok: true; disabled: string[]; skipped: string[]; unlinked: string[] }> {
  const { opts, full, state, person } = await actor(req, 401)
  await blockedReason(req, opts, 'disable')
  if (!(await mayControl(opts, req))) refuse('You can’t disable accounts.', 403, 'notAllowed')
  const apply = opts.disable?.apply
  if (typeof apply !== 'function' || typeof opts.disable?.isDisabled !== 'function') refuse('Disabling accounts isn’t turned on here.', 403, 'disableOff')
  const p = req.payload
  const me = String(full.id)
  const notFound = () => refuse('That account doesn’t exist.', 404, 'notFound')
  if (!exactId(p, opts, input.account)) notFound()
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : null
  // Only an exact `true` unlinks, and anything but a missing or `false` dryRun writes nothing: an unclear value does less.
  const unlink = input.decouple === true
  const dry = input.dryRun !== undefined && input.dryRun !== false

  const handled = new Set<string>()
  const disabled: string[] = []
  const skipped: string[] = []
  /** Rows this call took out, so an account approved into the set while it ran can still be found afterwards. */
  const removed: MemberRow[] = []
  let set: string | null = null
  let dissolved = false
  const entry = { actor: me, via: state.via, hat: state.hat, reason }

  /** Every check on a batch of accounts first, then the writes. A refusal here stops the whole call. */
  const round = async (accounts: HatsUser[]) => {
    for (const a of accounts) if (String(a.id) === me || String(a.id) === person) refuse('You can’t disable the account you’re signed in with.', 403, 'cannotDisableSelf')
    const protect = opts.disable?.protect
    if (protect)
      for (const a of accounts) {
        // Only an exact `false` leaves an account unprotected: a throw or any other answer keeps it safe.
        let open = false
        try {
          open = (await unmarked(req, () => protect({ req, actor: full, account: a }))) === false
        } catch {
          open = false
        }
        if (!open) refuse('That account is protected and can’t be disabled here.', 403, 'protectedAccount')
      }
    const todo: HatsUser[] = []
    for (const a of accounts) {
      handled.add(String(a.id))
      // Only an exact `true` skips. An answer that isn't clear gets `apply` again, which is the safe way round.
      if ((await disabledState(opts, req, a)) === 'yes') skipped.push(String(a.id))
      else todo.push(a)
    }
    if (dry) return void disabled.push(...todo.map((a) => String(a.id)))
    for (const a of todo) {
      try {
        await unmarked(req, () => apply!({ req, account: a, reason }))
      } catch (error) {
        p.logger.error({ msg: `Hats: disable.apply failed (${safeName(error)})` })
        refuse('Disabling didn’t finish. Run it again.', 500, 'failed')
      }
      disabled.push(String(a.id))
    }
    // Every session switched into or through these accounts ends, along with any the plugin keeps a record for.
    const ids = accounts.map((a) => String(a.id))
    await revokeSessions(p, { or: [{ user: { in: ids } }, { via: { in: ids } }] }, 'account disabled', req)
  }
  /** Approved accounts no round has handled yet: in the set as it is now, and among the rows this call took out. */
  const approvedLeft = async () => {
    const rows = [...(set !== null && !dissolved ? await rowsOf(p, set, req) : []), ...removed]
    const out: HatsUser[] = []
    for (const r of rows) {
      if (r.user == null || r.status !== 'approved' || handled.has(idOf(r.user)) || out.some((u) => String(u.id) === idOf(r.user))) continue
      const u = await loadAccount(p, idOf(r.user), req)
      if (u) out.push(u)
    }
    return out
  }

  const result = await change(req, false, async () => {
    const named = await loadAccount(p, String(input.account), req)
    if (!named) notFound()
    const row = await rowOf(p, String(named!.id), req)
    // A link nobody approved isn't a link yet, so an account waiting in a set is disabled on its own.
    set = all && row?.status === 'approved' ? idOf(row.link) : null
    await round([named!, ...(await approvedLeft()).filter((u) => String(u.id) !== String(named!.id))])
    const link = row ? idOf(row.link) : null
    const before = row && link && unlink ? await rowsOf(p, link, req) : []
    if (dry) {
      // What a real run would take out: the whole set for `disableAll`, the one account otherwise (and the last one
      // left with it, since a set of one isn't a link).
      const out = set !== null || before.length <= 2 ? before : before.filter((r) => idOf(r.user) === String(named!.id))
      return { result: { ok: true as const, disabled, skipped, unlinked: out.filter((r) => r.user != null).map((r) => idOf(r.user)) } }
    }
    let unlinked: string[] = []
    if (unlink && row && link) {
      if (set !== null) {
        removed.push(...(await removeSet(req, link)))
        dissolved = true
        unlinked = removed.filter((r) => r.user != null).map((r) => idOf(r.user))
      } else {
        await asPlugin(req, () => p.delete({ collection: MEMBERS as never, id: row.id, overrideAccess: true, req }))
        const left = new Set((await rowsOf(p, link, req)).map((r) => idOf(r.user)))
        unlinked = before.filter((r) => r.user != null && !left.has(idOf(r.user))).map((r) => idOf(r.user))
      }
    }
    await writeAudit(p, req, [...disabled.map((a) => ({ action: 'disabled' as const, account: a, ...entry })), ...unlinked.map((a) => ({ action: 'decoupled' as const, account: a, ...entry }))])
    const told = [...disabled]
    return {
      result: { ok: true as const, disabled, skipped, unlinked },
      after: async () => {
        if (dissolved && link) {
          const late = await sweepSet(req, link)
          removed.push(...late)
          unlinked.push(...late.filter((r) => r.user != null).map((r) => idOf(r.user)))
        }
        if (told.length) await tell(p, req, { type: 'accounts-disabled', payload: p, accounts: told, by: me, reason })
        if (unlinked.length && link) await tell(p, req, { type: 'decoupled', payload: p, link, accounts: unlinked, by: me })
      },
    }
  })
  if (dry) return result
  // An account approved into the set while this ran is disabled too, so none is missed. One that can't be (the
  // acting account, a protected one) refuses the call, which says so instead of passing over it.
  for (let pass = 0; pass < 3; pass++) {
    const late = await approvedLeft()
    if (!late.length) break
    const from = disabled.length
    await change(req, false, async () => {
      await round(late)
      const fresh = disabled.slice(from)
      await writeAudit(p, req, fresh.map((a) => ({ action: 'disabled' as const, account: a, ...entry })))
      return { result: null, after: async () => void (fresh.length && (await tell(p, req, { type: 'accounts-disabled', payload: p, accounts: fresh, by: me, reason }))) }
    })
  }
  return result
}
