import type { PayloadRequest } from 'payload'

import type { Hat, HatsUser, ResolvedHatsOptions } from './types.js'

/** Every value `stepUp.rememberPer` takes. Startup refuses any other. */
export const REMEMBER_PER: readonly unknown[] = ['account', 'set', 'hat']

/**
 * The key a good code is remembered under, or `null` when there is none to use. `'account'` (the default): the
 * account. `'set'`: the linked set when the account is in one, else the account. `'hat'`: the account and the hat
 * together, so an entry written under `'account'` or `'set'` never matches it. A missing hat under `'hat'`, or a
 * value that isn't one of the three, has no key: nothing is remembered and nothing is written.
 */
export const memoryKey = (opts: ResolvedHatsOptions, account: string, set: string | null, hat?: string | null): string | null => {
  const per: unknown = opts.stepUp?.rememberPer
  if (per === undefined || per === 'account') return account
  if (per === 'set') return set ? `set:${set}` : account
  if (per === 'hat') return typeof hat === 'string' && hat ? `hat:${JSON.stringify([account, hat])}` : null
  return null
}

/** Whether a good code was given recently enough to count. */
export const remembered = (opts: ResolvedHatsOptions, steppedUp: Record<string, string> | null | undefined, account: string, set: string | null, hat?: string | null) => {
  const key = memoryKey(opts, account, set, hat)
  const at = key === null || !steppedUp || !Object.hasOwn(steppedUp, key) ? null : steppedUp[key]
  return Boolean(at && Date.now() - new Date(at).getTime() < (opts.stepUp?.rememberMinutes ?? 180) * 60_000)
}

/**
 * Does moving to `hat` on `target` need a code (before any memory is taken into account)? Without `stepUpWhen` that is
 * the hat's `sensitive` flag. With it, the site's answer decides, and only an exact `false` skips the code: `true`, a
 * throw, a rejection or any other answer (`'no'`, `0`, `undefined`) asks.
 */
export async function needsStepUp(
  opts: ResolvedHatsOptions,
  args: { req: PayloadRequest; from: { user: HatsUser; hat: string | null }; target: HatsUser; hats: Hat[]; hat: Hat },
): Promise<boolean> {
  const when = opts.stepUpWhen
  if (!when) return Boolean(args.hat.sensitive)
  try {
    // The target as it would be worn: the account's last hat is all of its roles, so nothing is narrowed.
    const user = args.hat.id === args.hats.at(-1)?.id ? args.target : opts.wear(args.target, args.hat.id)
    const answer = await when({ req: args.req, from: args.from, to: { user, hat: args.hat.id } })
    return answer !== false
  } catch {
    return true
  }
}
