import type { AuthStrategy, Payload, PayloadRequest, Where } from 'payload'

import { disabledState, loadAccount } from './linking.js'
import { asPlugin, attachState, DISSOLVING, hatsOptions, idOf, relId, removeWhere, stillInTransaction, tell, withMark } from './state.js'
import { LINKS, MEMBERS, SESSIONS, type Hat, type HatsState, type HatsUser, type ResolvedHatsOptions } from './types.js'

type SessionDoc = { id: string; sid: string; user: string; via?: string | null; link?: string | null; hat?: string | null; steppedUp?: Record<string, string> | null; revokedAt?: string | null; expiresAt?: string | null }

export async function sessionBySid(payload: Payload, sid: string, req?: PayloadRequest) {
  const { docs } = await payload.find({ collection: SESSIONS as never, where: { sid: { equals: sid } }, limit: 1, depth: 0, overrideAccess: true, pagination: false, req })
  return (docs[0] as unknown as SessionDoc | undefined) ?? null
}

/** Removes one Payload session from an account, so its token stops working everywhere at once. */
export async function revokeSid(payload: Payload, userId: string, sid: string, req?: PayloadRequest) {
  const { users } = hatsOptions(payload)
  const user = (await payload.findByID({ collection: users as never, id: userId, depth: 0, overrideAccess: true, showHiddenFields: true, disableErrors: true, req })) as
    | (HatsUser & { sessions?: { id: string }[] })
    | null
  if (!user?.sessions?.some((s) => s.id === sid)) return
  // The same write Payload's own logout makes: only the sessions change.
  await payload.db.updateOne({ collection: users, id: user.id, data: { sessions: user.sessions.filter((s) => s.id !== sid) }, req, returning: false })
}

/**
 * Marks a session's record revoked instead of deleting it. Payload writes a user's whole `sessions` list at once, so a
 * sign-in at the same moment can put a revoked session back; the tombstone makes sure that session stays signed out,
 * rather than looking like a plain sign-in with every role. Tombstones go once they can't matter (`cleanupSessions`).
 */
export async function tombstone(payload: Payload, id: string, req?: PayloadRequest) {
  await payload.update({ collection: SESSIONS as never, id, data: { revokedAt: new Date().toISOString() } as never, overrideAccess: true, req })
}

/** Ends every switched session matching `where` (and its Payload session), e.g. after an unlink. */
export async function revokeSessions(payload: Payload, where: Where, reason: string, req?: PayloadRequest) {
  const live: Where = { and: [where, { revokedAt: { exists: false } }] }
  const { docs } = await payload.find({ collection: SESSIONS as never, where: live, limit: 0, depth: 0, overrideAccess: true, pagination: false, req })
  for (const s of docs as unknown as SessionDoc[]) {
    stillInTransaction(req)
    await revokeSid(payload, s.user, s.sid, req)
    await tombstone(payload, s.id, req)
  }
  // This can run inside the plugin's own writes (an unlink, a set dissolving, an account deleted), so the site's
  // handler runs unmarked, and one that fails or hangs can't block or undo them.
  if (docs.length) await tell(payload, req, { type: 'sessions-revoked', payload, sessions: docs.length, reason })
  return docs.length
}

/** A set with one account left isn't a link any more: remove it. */
export async function dissolveIfAlone(payload: Payload, link: string, req: PayloadRequest) {
  const { docs } = await payload.find({ collection: MEMBERS as never, where: { link: { equals: link } }, limit: 0, depth: 0, overrideAccess: true, pagination: false, req })
  if (docs.length > 1) return
  await withMark(req, DISSOLVING, () =>
    asPlugin(req, async () => {
      // By id one at a time, and gone already is fine: an account's clean-up may have removed a row a moment ago. A
      // row that fails to go throws, so the unlink or delete that set this off fails too, and isn't reported as done.
      for (const d of docs) await removeWhere(payload, { collection: MEMBERS as never, where: { id: { equals: d.id } }, overrideAccess: true, req })
      await removeWhere(payload, { collection: LINKS as never, where: { id: { equals: link } }, overrideAccess: true, req })
      // A row written for this set after the read above (an account joining at that moment, on a database without
      // transactions) would be left alone in a set that's gone; it goes too. With transactions the join's write to
      // the set's record conflicts with the delete above instead, and one of the two fails.
      await removeWhere(payload, { collection: MEMBERS as never, where: { link: { equals: link } }, overrideAccess: true, req })
    }),
  )
  await revokeSessions(payload, { link: { equals: link } }, 'set dissolved', req)
}

/** The approved set two accounts are both in, or null. Read fresh every time. */
export async function sharedLink(payload: Payload, a: string, b: string, req?: PayloadRequest) {
  const { docs } = await payload.find({
    collection: MEMBERS as never,
    where: { and: [{ user: { in: [a, b] } }, { status: { equals: 'approved' } }] },
    limit: 2,
    depth: 0,
    overrideAccess: true,
    pagination: false,
    req,
  })
  // Only rows for exactly these two accounts count (on MongoDB a query for the text "null" can match a row whose
  // account was cleared).
  const rows = (docs as unknown as { link: unknown; user: unknown }[]).filter((d) => d.user != null && (idOf(d.user) === a || idOf(d.user) === b))
  const [x, y] = rows
  if (a === b) return x ? idOf(x.link) : null
  return x && y && idOf(x.user) !== idOf(y.user) && idOf(x.link) === idOf(y.link) ? idOf(x.link) : null
}

/**
 * Whether a hat is offered to switch into. Only a missing `hidden` (undefined) or exactly `false` offers it: `true`,
 * `null`, `'false'`, `1` or anything else hides it. Hiding only ever refuses switches and shows less, so an unclear
 * value is read the narrow way.
 */
export const isOffered = (h: Hat) => h.hidden === undefined || h.hidden === false

/**
 * The hat a session wears, from the account's current hats. A worn hat the account no longer has falls to the narrowest.
 * `hidden` plays no part here: a session keeps a hidden hat it wears, and the fallback is the narrowest hat even when
 * that one is hidden, because a wider fallback would give the session roles it didn't have.
 */
export function wornHat(hats: Hat[], s: Pick<SessionDoc, 'hat' | 'via'> | null): Hat | null {
  if (!hats.length) return null
  if (!s?.hat) return s?.via ? hats[0]! : null
  return hats.find((h) => h.id === s.hat) ?? hats[0]!
}

/**
 * The user as the rest of the site sees them: narrowed to the hat this session wears. A switched session whose set
 * is gone is revoked and signed out. Anything unexpected throws, which signs the request out: never full roles.
 */
export async function applyHat(payload: Payload, opts: ResolvedHatsOptions, user: HatsUser): Promise<HatsUser | null> {
  const sid = user._sid
  if (!sid) return user // API keys and other non-session sign-ins: the site's own business.
  const s = await sessionBySid(payload, sid)
  if (s && String(s.user) !== String(user.id)) throw new Error('Hats: this session belongs to another account.')
  if (s?.revokedAt) {
    // A revoked session that came back (see `tombstone`): end it again, and sign this request out.
    await revokeSid(payload, String(user.id), sid)
    return null
  }
  if (s?.via) {
    // The account this session was switched in through must still exist. If its delete failed partway (a database
    // error without a transaction), its member row can outlive it: the session is refused all the same.
    const there = await payload.db.count({ collection: opts.users, where: { id: { equals: relId(payload, opts.users, s.via) } } })
    if (!there?.totalDocs) {
      await revokeSessions(payload, { sid: { equals: sid } }, 'account deleted')
      return null
    }
    const link = await sharedLink(payload, String(user.id), String(s.via))
    if (!link || link !== String(s.link)) {
      await revokeSessions(payload, { sid: { equals: sid } }, 'no longer linked')
      return null
    }
    // The person who first signed in must still be allowed in. A host that disabled them outside disableAccount
    // ends the switched session here, on the next request.
    const first = await loadAccount(payload, String(s.via))
    if (!first || (await disabledState(opts, undefined, first)) !== 'no') {
      await revokeSessions(payload, { sid: { equals: sid } }, 'first account disabled')
      return null
    }
  }
  const hats = opts.hatsOf(user)
  // A session the plugin keeps a record for (switched into, or wearing a hat) whose account now has no hats at all,
  // e.g. one a site disabled: sign it out. Without a hat to narrow to it would otherwise get every role.
  if (!hats.length && s && (s.via || s.hat)) {
    await revokeSessions(payload, { sid: { equals: sid } }, 'no hats left')
    return null
  }
  const hat = wornHat(hats, s)
  const state: HatsState = { sid, hat: hat?.id ?? null, via: s?.via ? String(s.via) : null, link: s?.link ? String(s.link) : null }
  if (!hat || hat.id === hats.at(-1)!.id) return attachState(user, state)
  const narrowed = opts.wear(user, hat.id)
  const held = new Map(hats.map((h) => [h.id, h]))
  const after = opts.hatsOf(narrowed)
  // Wearing a hat never adds one, and an ordinary hat never carries a sensitive one with it.
  for (const h of after) if (!held.has(h.id)) throw new Error(`Hats: wearing "${hat.id}" added "${h.id}", which the account doesn't hold.`)
  for (const h of after) if (h.sensitive && !hat.sensitive) throw new Error(`Hats: wearing "${hat.id}" kept the sensitive hat "${h.id}".`)
  // A wear() that hands back the same object didn't narrow anything: refuse rather than act in every role.
  if (narrowed === user) throw new Error(`Hats: wear("${hat.id}") returned the user unchanged; it must return a narrowed copy.`)
  return attachState(narrowed, state)
}

/** Every auth strategy, wrapped so a signed-in user of our collection is narrowed before `req.user` exists. */
export function wrapStrategies(payload: Payload, opts: ResolvedHatsOptions) {
  payload.authStrategies = payload.authStrategies.map(
    (strategy): AuthStrategy => ({
      ...strategy,
      authenticate: async (args) => {
        const result = await strategy.authenticate(args)
        const user = result.user as HatsUser | null
        if (!user || user.collection !== opts.users) return result
        const worn = await applyHat(payload, opts, user)
        return { ...result, user: (worn as never) ?? null }
      },
    }),
  )
}

const DAY = 86_400_000

/**
 * Deletes session records that can't matter any more: expired over a day ago, and with no unexpired Payload session
 * of that id left on the account. A record whose Payload session was kept alive (a refresh moves its expiry) stays,
 * because deleting it would turn a narrowed or switched session into a plain one. At most `max` per call.
 */
export async function cleanupSessions(payload: Payload, req?: PayloadRequest, max = 50) {
  const { users } = hatsOptions(payload)
  const before = new Date(Date.now() - DAY).toISOString()
  const { docs } = await payload.find({ collection: SESSIONS as never, where: { expiresAt: { less_than: before } }, limit: max, depth: 0, overrideAccess: true, pagination: false, req })
  let removed = 0
  for (const s of docs as unknown as SessionDoc[]) {
    const user = (await payload.findByID({ collection: users as never, id: s.user, depth: 0, overrideAccess: true, showHiddenFields: true, disableErrors: true, req })) as
      | { sessions?: { id: string; expiresAt?: string | Date }[] }
      | null
    const alive = user?.sessions?.some((x) => x.id === s.sid && (!x.expiresAt || new Date(x.expiresAt).getTime() > Date.now()))
    if (alive) continue
    await payload.delete({ collection: SESSIONS as never, id: s.id, overrideAccess: true, req })
    removed++
  }
  return removed
}
