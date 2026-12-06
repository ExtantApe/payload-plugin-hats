import { APIError, type Payload, type PayloadRequest } from 'payload'

import { actor, blockedReason, loginBar, refuse } from './endpoints.js'
import { checkLink, disabledState, exactId, loadAccount, mayBeLinked } from './linking.js'
import { isOffered, sessionBySid, sharedLink, wornHat } from './sessions.js'
import { tell } from './state.js'
import { needsStepUp, remembered } from './stepup.js'
import type { HatsUser } from './types.js'

export type AccountToSignInOptions = {
  /** The caller's own request. The answer is for `req.user`, so without it every call is refused (`signIn`). */
  req?: PayloadRequest
  /**
   * The default hat the host keeps for the target account, if it keeps one. The plugin stores none. A hat the account
   * doesn't hold, or one that is hidden, is passed over for the account's narrowest hat.
   */
  defaultHat?: string | null
}

export type AccountToSignInResult =
  | {
      ok: true
      /** The linked account, as asked. */
      account: string
      /** That account's own default hat, or null when it has no hats. Never the hat worn on the caller's account. */
      hat: string | null
      /** The account the caller signed in with. */
      via: string
      /** Whether `hat` still needs a code. The answer never carries a session either way. */
      needsStepUp: boolean
    }
  | { ok: false; /** For server code and logs only. Never send it to a browser: see `signInAnswer`. */ reason: string }

type Ok = Extract<AccountToSignInResult, { ok: true }>

/**
 * Whether the caller may sign in with a linked account, and the hat that account would start in. A read for server
 * code: it writes nothing and issues no session, cookie or token. A session for the account comes only from
 * `switchSession`, which runs every check again, the code for a sensitive hat included.
 *
 * It answers ok only for an account with an approved row in the same set as the account the caller is acting as,
 * read from the database on every call. It is refused for the caller's own account (`sameAccount`), while `blocked`
 * says no (`blocked`, asked with the action `signIn`, which is where a host refuses a masquerade), for an account
 * Payload's own login would turn away (`locked`, `unverified`), and by the shared link check (`disabled`,
 * `notLinkable`, `setFull`). Everything else is `notLinked`.
 *
 * `hat` is the target account's own: the host's `defaultHat` when the account holds it and it is offered, otherwise
 * the account's narrowest hat. The hat worn on the caller's account plays no part.
 *
 * It never throws for a refusal, and an error from a host hook is a refusal too (`failed`).
 */
export async function accountToSignIn(payload: Payload, accountId: string | number, options: AccountToSignInOptions = {}): Promise<AccountToSignInResult> {
  try {
    return await core(payload, accountId, options ?? {})
  } catch (error) {
    if (error instanceof APIError) {
      const reason = (error.data as { reason?: unknown } | undefined)?.reason
      return { ok: false, reason: typeof reason === 'string' ? reason : 'failed' }
    }
    payload?.logger?.warn({ err: error }, 'Hats: accountToSignIn refused after an unexpected error')
    return { ok: false, reason: 'failed' }
  }
}

async function core(payload: Payload, accountId: unknown, options: AccountToSignInOptions): Promise<Ok> {
  const req = options.req
  // The caller is whoever `req.user` is, on this Payload. Nothing else says who is asking.
  if (!req || req.payload !== payload) refuse('Sign in first.', 401, 'signIn')
  const { opts, full, state, person } = await actor(req!, 401, false)
  await blockedReason(req!, opts, 'signIn')
  const me = String(full.id)
  const notLinked = () => refuse('That account isn’t linked to this one.', 403, 'notLinked')
  // Only an id exactly as the account has it, before any query.
  if (!exactId(payload, opts, accountId)) notLinked()
  const to = String(accountId)

  // Both rows approved and in one set, read now. An account in another set, one still waiting and one that doesn't
  // exist all answer the same.
  const link = to === me ? null : await sharedLink(payload, me, to, req)
  if (to !== me && !link) notLinked()
  const target = to === me ? full : await loadAccount(payload, to, req)
  if (!target) notLinked()
  // The shared check every way of linking runs. It refuses the caller's own account first (`sameAccount`), then a
  // disabled account, one `canBeLinked` rules out, and a set over `maxLinked`.
  const check = await checkLink(payload, opts, { req: req!, set: link, members: [full, target!], joining: [], count: 'approved' })
  if (!check.ok) {
    // A row that moved between the two reads: no longer the link that was read.
    if (check.reason === 'alreadyLinked') notLinked()
    refuse(check.message, check.status, check.reason)
  }
  // The person who first signed in is held to the same checks as the switch holds them to: if they have become a minor
  // or been disabled since, nothing is offered on their session.
  if (to !== me && String(person) !== me) {
    const first = await loadAccount(payload, String(person), req)
    if (!first || (await disabledState(opts, req!, first)) !== 'no' || !(await mayBeLinked(opts, req!, first))) refuse('Switching isn’t available for that account.', 403, 'notAvailable')
  }
  const bar = loginBar(payload, opts, target!)
  if (bar === 'locked') refuse('That account is locked. Try again later.', 403, 'locked')
  if (bar === 'unverified') refuse('That account’s email isn’t confirmed yet.', 403, 'unverified')

  // The target's own hats only. A stored default the account no longer holds falls to the narrowest, never a wider one.
  const hats = opts.hatsOf(target!)
  const kept = typeof options.defaultHat === 'string' ? hats.find((h) => h.id === options.defaultHat) : undefined
  const hat = kept && isOffered(kept) ? kept : (hats[0] ?? null)
  // A hidden narrowest hat isn't offered, and the answer never moves up to a wider one: the switch refuses the same way.
  if (hat && !isOffered(hat)) refuse('Choose one of that account’s hats.', 400, 'chooseHat')

  // The same question the switch asks, with the same memory, so this answer and the switch agree.
  let code = false
  if (hat) {
    const s = await sessionBySid(payload, state.sid, req)
    const own = opts.hatsOf(full)
    const from = { user: req!.user as HatsUser, hat: wornHat(own, s)?.id ?? own.at(-1)?.id ?? null }
    code = (await needsStepUp(opts, { req: req!, from, target: target!, hats, hat })) && !remembered(opts, s?.steppedUp, to, link)
  }
  const result: Ok = { ok: true, account: to, hat: hat?.id ?? null, via: person, needsStepUp: code }
  await tell(payload, req, { type: 'sign-in-account', req: req!, from: me, account: to, hat: result.hat, via: person, needsStepUp: code })
  return result
}

export type SignInAnswer =
  | { status: 200; body: { ok: true; account: string; hat: string | null; needsStepUp: boolean } }
  | { status: 403; body: { ok: false; reason: 'notAvailable'; message: string } }

const REFUSED: SignInAnswer = Object.freeze({
  status: 403,
  body: Object.freeze({ ok: false, reason: 'notAvailable', message: 'You can’t sign in with that account.' }),
}) as SignInAnswer

/**
 * What a route may send to a browser for an `accountToSignIn` result. Every refusal gets the one same status and body,
 * whatever its reason, so the answer can't be used to learn who is linked to whom.
 */
export function signInAnswer(result: AccountToSignInResult): SignInAnswer {
  if (!result || result.ok !== true) return REFUSED
  return { status: 200, body: { ok: true, account: result.account, hat: result.hat, needsStepUp: result.needsStepUp } }
}
