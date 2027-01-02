import type { Payload, Where } from 'payload'

import { newToken } from './state.js'
import { SESSIONS } from './types.js'

/** Wrong step-up codes one person may give for one account before the switch answers `tooMany` (429). */
export const CODE_TRIES = 5
/** Codes `stepUp.challenge` may be asked to send for one person and one account in the same time. */
export const CODE_SENDS = 5
/** The time both counts cover, in minutes. A try or a send stops counting this long after it was made. */
export const TRIES_MINUTES = 15

/**
 * What a row counts. Kept in the session record's `link` field, which for a real session holds a set's id: a set id
 * is never one of these, so no query for a set's sessions can match a count row, and a count row is never a session.
 */
export const TRY = 'hats:code-try'
export const SEND = 'hats:code-send'
type Kind = typeof TRY | typeof SEND

/**
 * Step-up tries and code sends, counted in the database the plugin already has, so the count holds across server
 * instances with no new collection or field. Each is a `hat-sessions` record that is never a session: a random `sid`
 * no token carries, `revokedAt` set (so nothing that looks for live sessions sees it), `user` the account the code is
 * for, `via` the person who signed in, and `expiresAt` the end of its window. The writes go without the request, so
 * a host transaction that rolls back can't take a count back, and each is in the database before it is counted.
 */
export function stepUpTries(payload: Payload, person: string, target: string) {
  const of = (kind: Kind, extra?: Where): Where => ({
    and: [{ link: { equals: kind } }, { user: { equals: target } }, { via: { equals: person } }, ...(extra ? [extra] : [])],
  })
  const count = async (kind: Kind) =>
    (await payload.count({ collection: SESSIONS as never, where: of(kind, { expiresAt: { greater_than: new Date().toISOString() } }), overrideAccess: true })).totalDocs
  return {
    count,
    /** Records one try or send, then counts it with every other one in its window (this one included). */
    async add(kind: Kind) {
      const now = Date.now()
      // Rows for this pair whose window is over can't matter: they go here, so the records stay few. Two sweeps at
      // once can collide, and the count skips old rows anyway, so a sweep that fails is left for the next one.
      await payload.delete({ collection: SESSIONS as never, where: { and: [{ link: { in: [TRY, SEND] } }, { user: { equals: target } }, { via: { equals: person } }, { expiresAt: { less_than: new Date(now).toISOString() } }] }, overrideAccess: true }).catch(() => {})
      const row = (await payload.create({
        collection: SESSIONS as never,
        data: { sid: `hats-try:${newToken()}`, user: target, via: person, link: kind, revokedAt: new Date(now).toISOString(), expiresAt: new Date(now + TRIES_MINUTES * 60_000).toISOString() } as never,
        overrideAccess: true,
      })) as { id: string | number }
      return { id: row.id, total: await count(kind) }
    },
    /** Takes back one row: a try that was refused before it reached the check, or a send that didn't go. */
    async drop(id: string | number) {
      await payload.delete({ collection: SESSIONS as never, where: { id: { equals: id } }, overrideAccess: true })
    },
    /** A good code clears the wrong ones before it, for this person and this account. A clear that fails leaves the
     * count higher until its window ends, which is the safe side, so it doesn't undo a good code. */
    async clear(kind: Kind) {
      await payload.delete({ collection: SESSIONS as never, where: of(kind), overrideAccess: true }).catch(() => {})
    },
  }
}
