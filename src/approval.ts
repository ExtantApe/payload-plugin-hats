import type { PayloadRequest } from 'payload'

import { exactlyTrue } from './access.js'
import { disabledState, loadAccount, mayBeLinked } from './linking.js'
import { hatsStateOf } from './state.js'
import { MEMBERS, type HatsUser, type ResolvedHatsOptions } from './types.js'

/** Why an approval is refused. The admin form and `approveLink` share these, so the two can't drift. */
export type ApprovalRefusal = { reason: 'notApprover' | 'ownSet' | 'setFull'; message: string }

/**
 * Whether the request's user may approve links: signed in to the site's users collection, linking on, and
 * `canApproveLinks` answering exactly `true`. A truthy value or a thrown error is a no.
 */
export async function isApprover(opts: ResolvedHatsOptions, req: PayloadRequest) {
  const user = req.user as HatsUser | null
  if (!user || user.collection !== opts.users || !opts.canApproveLinks) return false
  const ask = opts.canApproveLinks
  return exactlyTrue(() => ask({ req, user }))
}

/**
 * In a switched session the person who first signed in is the one acting. They must still be someone the host lets be
 * linked and who isn't disabled, as everywhere else in a switched session. Anything unclear is a no. True when the
 * session isn't switched.
 */
export async function firstSignerStands(opts: ResolvedHatsOptions, req: PayloadRequest) {
  const me = req.user as HatsUser | null
  const via = me ? hatsStateOf(me)?.via : undefined
  if (via == null || String(via) === String(me!.id)) return true
  const first = await loadAccount(req.payload, String(via), req)
  return !!first && (await disabledState(opts, req, first)) === 'no' && (await mayBeLinked(opts, req, first))
}

/**
 * The one approval rule. The approver is `req.user`, never an id passed in. It's refused when:
 *   - `req.user` isn't an approver (`notApprover`);
 *   - the approver, or the account they signed in with (`via`), is in the set or is one of the accounts joining it
 *     (`ownSet`), so nobody approves their own link;
 *   - the set's approved rows, leaving out `except`, plus `approving` would pass `maxLinked` (`setFull`).
 * `link` is null for a set that doesn't exist yet. Returns null when the approval may go ahead.
 */
export async function approvalRefusal(
  req: PayloadRequest,
  opts: ResolvedHatsOptions,
  args: { link: string | null; joining?: string[]; approving: number; except?: string },
): Promise<ApprovalRefusal | null> {
  if (!(await isApprover(opts, req))) return { reason: 'notApprover', message: 'You can’t approve links.' }
  const me = req.user as HatsUser
  if (!(await firstSignerStands(opts, req))) return { reason: 'notApprover', message: 'You can’t approve links.' }
  const people = [String(me.id), hatsStateOf(me)?.via].filter(Boolean) as string[]
  const ownSet = { reason: 'ownSet' as const, message: 'You can’t approve a set you belong to. Ask another administrator.' }
  if ((args.joining ?? []).some((j) => people.includes(j))) return ownSet
  if (args.link != null) {
    const mine = await req.payload.count({ collection: MEMBERS as never, where: { and: [{ link: { equals: args.link } }, { user: { in: people } }] }, overrideAccess: true, req })
    if (mine.totalDocs > 0) return ownSet
  }
  // The size limit holds at approval too, whatever happened before: a set never has more approved accounts than maxLinked.
  const approved = args.link == null
    ? 0
    : (
        await req.payload.count({
          collection: MEMBERS as never,
          where: { and: [{ link: { equals: args.link } }, { status: { equals: 'approved' } }, ...(args.except != null ? [{ id: { not_equals: args.except } }] : [])] },
          overrideAccess: true,
          req,
        })
      ).totalDocs
  if (approved + args.approving > opts.maxLinked) return { reason: 'setFull', message: `A set can hold at most ${opts.maxLinked} accounts.` }
  return null
}
