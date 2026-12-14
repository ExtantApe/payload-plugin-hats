import type { PayloadRequest, CollectionAfterChangeHook, CollectionAfterDeleteHook, CollectionAfterLogoutHook, Config, Plugin, Where } from 'payload'

import { runDecouple, runDisable, runList, runUnlink, type DecoupleResult, type DisableInput, type DisableResult, type LinkedAccount, type LinkedAccountsResult, type UnlinkResult } from './accounts.js'
import { hatCollections } from './collections.js'
import { hatEndpoints, runRequestLink, runSwitch, type LinkRequestResult, type SwitchInput, type SwitchResult } from './endpoints.js'
import { revokeSessions, wrapStrategies } from './sessions.js'
import { REMEMBER_PER } from './stepup.js'
import { asPlugin, changeWhere, holdEvents, newToken, ownHook, relId, removeWhere, serial, unmarkForeignHooks, watchTransactions } from './state.js'
import { LINKS, MEMBERS, REQUESTS, SESSIONS, type HatsOptions, type HatsUser, type ResolvedHatsOptions } from './types.js'

export { hatsStateOf } from './state.js'
export { rememberKey, rememberedAt } from './stepup.js'
export { applyHat, cleanupSessions, revokeSessions } from './sessions.js'
export { LINKS, MEMBERS, REQUESTS, SESSIONS } from './types.js'
export { getLinkedSet, HatsRefusal, linkTrusted } from './linking.js'
export type { LinkedSet, LinkTrustedInput, LinkTrustedResult } from './linking.js'
export { accountToSignIn, signInAnswer } from './signin.js'
export type { AccountToSignInOptions, AccountToSignInResult, SignInAnswer } from './signin.js'
export type { DecoupleResult, DisableInput, DisableResult, LinkedAccount, LinkedAccountsResult, LinkRequestResult, SwitchInput, SwitchResult, UnlinkResult }
export { approveLink, checkLinks, linkAccounts } from './link.js'
export type { ApproveInput, LinkCheck, LinkInput, LinkProblem, LinkReason, LinkResult, LinkRowStatus } from './link.js'

/**
 * Switch the signed-in person's hat or account from a site's own route, without the picker. It runs the same code as
 * `POST /api/hats/switch`, in the same order (blocked, notLinked, showSwitch, the step-up checks, the session record,
 * the old session's revoke), and has no option that skips one. It acts only for `req.user`: with nobody signed in it
 * is refused (`signIn`, 401). It never throws for a refusal. An error from a site hook is a refusal too.
 *
 * On `{ ok: true }` the route must send `cookie` back as `Set-Cookie`. Call it only from a same-origin POST, never
 * from a GET: a GET can be started by a link on another site, and `SameSite=Lax` still sends the sign-in cookie on it.
 */
export const switchSession = (req: PayloadRequest, input: { account?: string | number | null; hat?: string; code?: string }): Promise<SwitchResult> => runSwitch(req, input)

/**
 * Ask to link the signed-in account with the account at `email`, from a site's own route. It runs the same code as
 * `POST /api/hats/link`, the fixed answer time included, and has no option that skips a check. It acts only for
 * `req.user` and never throws for a refusal. `{ ok: true }` means the request was taken, whatever the address: a
 * route should answer 202 with the same words every time.
 */
export const requestLink = (req: PayloadRequest, input: { email: string }): Promise<LinkRequestResult> => runRequestLink(req, input)

/**
 * The linked accounts of the signed-in account, as it may see them: itself and the approved accounts. An account
 * still waiting is left out. Listing your own set is always open, in a read-only session too. With `of`, a controller
 * (`canControlAccounts`) reads another account's set, every row with its status. It acts only for `req.user`.
 */
export const listLinkedAccounts = (req: PayloadRequest, input: { of?: string | number } = {}): Promise<LinkedAccountsResult> => runList(req, input)

/**
 * Take one account out of its set, from a site's own route. It runs the same code as `POST /api/hats/unlink`. Your
 * own account can always leave. Another account needs an approved account in the same set, or any account in it
 * while nobody is approved yet, or a controller. It acts only for `req.user` and never throws for a refusal.
 */
export const unlinkAccount = (req: PayloadRequest, input: { account?: string | number } = {}): Promise<UnlinkResult> => runUnlink(req, input)

/**
 * Dissolve the whole set an account is in (default: the signed-in account's). Every account stays whole, and every
 * session switched through the set ends. For an approved account in that set, or a controller. It runs the same code
 * as `POST /api/hats/decouple`, acts only for `req.user` and never throws for a refusal.
 */
export const decouple = (req: PayloadRequest, input: { account?: string | number } = {}): Promise<DecoupleResult> => runDecouple(req, input)

/**
 * Disable one account, through the host's `disable.apply`. For a controller only, and never the account the caller
 * is signed in with or a protected one. The plugin adds no endpoint for it: call it from your own admin route.
 * `dryRun: true` runs every check and writes nothing. It acts only for `req.user` and never throws for a refusal.
 */
export const disableAccount = (req: PayloadRequest, input: DisableInput): Promise<DisableResult> => runDisable(req, input, false)

/** The header switch as the admin config names it: a plain path, or with the site's text as client props. Only strings are passed on. */
export const switchEntry = (setting: HatsOptions['adminSwitch']): string | { path: string; clientProps: Record<string, unknown> } => {
  const path = '@extantape/payload-plugin-hats/client#HatSwitcher'
  if (!setting || typeof setting !== 'object') return path
  const strings = (o: unknown) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([, v]) => typeof v === 'string' && v.trim() !== ''))
  const clientProps: Record<string, unknown> = {}
  const hatHelp = strings(setting.hatHelp)
  const accountTitles = strings(setting.accountTitles)
  if (Object.keys(hatHelp).length) clientProps.hatHelp = hatHelp
  if (Object.keys(accountTitles).length) clientProps.accountTitles = accountTitles
  return Object.keys(clientProps).length ? { path, clientProps } : path
}

/** Disable every approved account in `account`'s set, with the same rules as `disableAccount`. An account still waiting in the set is never touched. */
export const disableAll = (req: PayloadRequest, input: DisableInput): Promise<DisableResult> => runDisable(req, input, true)
export type { AuditEntry, Hat, HatsAction, HatsEvent, HatsOptions, HatsState, HatsUser, LinkSource, PageColors, Refusal, StepUpContext } from './types.js'

/**
 * Hats for Payload. One person can link up to `maxLinked` accounts and switch between them, and an account that
 * holds several roles acts in one at a time (a "hat"). Switching into a sensitive hat asks for the site's second
 * factor. Every switched session is checked against its linked set on every request, and ends the moment the set,
 * the membership or the account's roles change.
 */
/** A set's label once the account that started it is deleted (its old label names that account). */
const DELETED_STARTER = 'Started by a deleted account'

export const hats =
  (options: HatsOptions): Plugin =>
  (config: Config): Config => {
    const opts: ResolvedHatsOptions = {
      users: 'users',
      maxLinked: 4,
      confirmHours: 24,
      linkAnswerMs: 2000,
      showSwitch: undefined as never,
      adminSwitch: true,
      sendEmail: ({ payload, to, subject, text }) => payload.sendEmail({ to, subject, text }),
      ...options,
    }
    if (opts.maxLinked < 2) throw new Error('hats: maxLinked must be at least 2.')
    if (typeof opts.linkAnswerMs !== 'number' || !Number.isFinite(opts.linkAnswerMs) || opts.linkAnswerMs < 0 || opts.linkAnswerMs > 2_147_483_647) throw new Error('hats: linkAnswerMs must be a number of milliseconds, from 0 to 2147483647.')
    if (opts.stepUp && opts.stepUp.rememberPer !== undefined && !REMEMBER_PER.includes(opts.stepUp.rememberPer)) throw new Error("hats: stepUp.rememberPer must be 'account', 'set' or 'hat'.")
    if (opts.canBeLinked !== undefined && typeof opts.canBeLinked !== 'function') throw new Error('hats: canBeLinked must be a function. A mistyped value would leave the check off.')
    if (opts.disable !== undefined && (typeof opts.disable !== 'object' || opts.disable === null || typeof opts.disable.isDisabled !== 'function')) throw new Error('hats: disable must be an object with an isDisabled function. A mistyped value would leave the check off.')
    // Each of these changes what is allowed or recorded. A mistyped one would be skipped without a word, so it stops the start.
    if (opts.blocked !== undefined && typeof opts.blocked !== 'function') throw new Error('hats: blocked must be a function. A mistyped value would leave every action open.')
    if (opts.limit !== undefined && typeof opts.limit !== 'function') throw new Error('hats: limit must be a function. A mistyped value would leave link requests unlimited.')
    if (opts.audit !== undefined && typeof opts.audit !== 'function') throw new Error('hats: audit must be a function. A mistyped value would leave changes unrecorded.')
    if (opts.disable?.protect !== undefined && typeof opts.disable.protect !== 'function') throw new Error('hats: disable.protect must be a function. A mistyped value would leave every account open to a disable.')
    if (opts.disable?.apply !== undefined && typeof opts.disable.apply !== 'function') throw new Error('hats: disable.apply must be a function. A mistyped value would disable nothing.')
    if (opts.stepUp?.challenge !== undefined && typeof opts.stepUp.challenge !== 'function') throw new Error('hats: stepUp.challenge must be a function. A mistyped value would send no code.')
    const users = (config.collections ?? []).find((c) => c.slug === opts.users)
    if (!users?.auth) throw new Error(`hats: no auth collection "${opts.users}".`)
    if (typeof users.auth === 'object' && users.auth.useSessions === false) throw new Error('hats: needs Payload sessions; remove auth.useSessions: false.')
    for (const slug of ['hat-links', MEMBERS, SESSIONS, REQUESTS])
      if ((config.collections ?? []).some((c) => c.slug === slug)) throw new Error(`hats: a collection "${slug}" already exists.`)

    // MongoDB keeps 0.4.0's schema and indexes exactly; only SQL adapters (every other adapter Payload ships) get the
    // nullable account columns their foreign keys need.
    const sql = (config.db as { name?: unknown } | undefined)?.name !== 'mongoose'

    const ids = (u: unknown) => new Set(opts.hatsOf(u as HatsUser).map((h) => h.id))
    // Losing a hat ends every session switched into the account: it comes back in through the switch, re-checked.
    const afterChange: CollectionAfterChangeHook = ownHook(async ({ doc, previousDoc, operation, req }) => {
      if (operation !== 'update' || !previousDoc) return doc
      const now = ids(doc)
      if ([...ids(previousDoc)].some((h) => !now.has(h))) await revokeSessions(req.payload, { and: [{ user: { equals: String(doc.id) } }, { via: { exists: true } }, { via: { not_equals: null } }] }, 'lost a role', req)
      return doc
    })
    // Once an account is deleted, nothing of the plugin's points at it. This runs in afterDelete, so only for a delete
    // that happened: one refused or failed before it (a site hook, access, one document of a bulk delete) changes
    // nothing here. It runs before the site's own afterDelete hooks, inside the delete's transaction where there is
    // one. On SQL databases the foreign keys have already set these columns to null, so null rows go too. Payload runs
    // a bulk delete's documents side by side; `serial` runs this one account at a time. Any database failure in here
    // throws, so the delete fails with it: with a transaction that Payload then ends, the whole delete is undone (a
    // plain error in one document of a default bulk delete doesn't end it, see the README), and without one the caller
    // still gets the error (a switched session through the deleted account is refused anyway, see `applyHat`).
    // Its events (a leaving, revoked sessions) wait for the delete's transaction to commit, or for this to finish
    // without one (see `holdEvents`). Once that transaction has ended under it, every database call made from here
    // is refused at the moment the adapter looks up its transaction, one already under way included (see
    // `watchTransactions`), so nothing of it is written outside the transaction.
    const afterDelete: CollectionAfterDeleteHook = ownHook(async ({ id, req }) => holdEvents(req, async () => {
      const p = req.payload
      const me = relId(p, opts.users, id)
      const mineOrGone = (field: string): Where => ({ or: [{ [field]: { equals: me } }, { [field]: { exists: false } }] })
      await serial(req, () =>
        asPlugin(req, async () => {
          // One row at a time, so each leaving takes its set's members as they are at that moment.
          const rows = await p.find({ collection: MEMBERS as never, where: mineOrGone('user'), limit: 0, depth: 0, overrideAccess: true, pagination: false, req })
          for (const r of rows.docs) await removeWhere(p, { collection: MEMBERS as never, where: { id: { equals: r.id } }, overrideAccess: true, req })
          await removeWhere(p, { collection: REQUESTS as never, where: mineOrGone('requestedBy'), overrideAccess: true, req })
          // Requests to the account stay, emptied, until they expire: they still count toward the asker's limit, so
          // deleting an account frees nothing the asker could notice. At most one request holds the account.
          await changeWhere(p, { collection: REQUESTS as never, where: { or: [{ account: { equals: me } }, { holds: { equals: `account:${String(id)}` } }] }, data: { account: null, holds: `none:${newToken()}`, tokenHash: null } as never, overrideAccess: true, req })
          // Who started a set, added or approved an account: cleared, along with the set's label, which names them.
          // Only sets this account started: on SQL its foreign key has already cleared `requestedBy`, so a cleared one
          // still carrying a starter's name counts too. Sets cleared before keep their label and aren't written again.
          const startedBy: Where = { or: [{ requestedBy: { equals: me } }, { and: [{ requestedBy: { exists: false } }, { label: { not_equals: DELETED_STARTER } }] }] }
          await changeWhere(p, { collection: LINKS as never, where: startedBy, data: { requestedBy: null, label: DELETED_STARTER } as never, overrideAccess: true, req })
          for (const field of ['addedBy', 'approvedBy'])
            await changeWhere(p, { collection: MEMBERS as never, where: { and: [{ [field]: { equals: me } }, { user: { exists: true } }] }, data: { [field]: null } as never, overrideAccess: true, req })
        }),
      )
      await revokeSessions(p, { or: [{ user: { equals: String(id) } }, { via: { equals: String(id) } }] }, 'account deleted', req)
    }))
    const afterLogout: CollectionAfterLogoutHook = ownHook(async ({ req }) => {
      const sid = (req.user as HatsUser | null)?._sid
      if (sid) await changeWhere(req.payload, { collection: SESSIONS as never, where: { sid: { equals: sid } }, data: { revokedAt: new Date().toISOString() } as never, overrideAccess: true, req })
    })

    const onInit = config.onInit
    return {
      ...config,
      collections: [
        ...(config.collections ?? []).map((c) =>
          c.slug === opts.users
            ? {
                ...c,
                hooks: {
                  ...c.hooks,
                  afterChange: [...(c.hooks?.afterChange ?? []), afterChange],
                  afterDelete: [afterDelete, ...(c.hooks?.afterDelete ?? [])],
                  afterLogout: [...(c.hooks?.afterLogout ?? []), afterLogout],
                },
              }
            : c,
        ),
        ...hatCollections(opts, sql),
      ],
      endpoints: [...(config.endpoints ?? []), ...hatEndpoints(opts.pageTheme)],
      admin:
        opts.adminSwitch === false
          ? config.admin
          : { ...config.admin, components: { ...config.admin?.components, actions: [...(config.admin?.components?.actions ?? []), switchEntry(opts.adminSwitch)] } },
      custom: { ...config.custom, hats: opts },
      onInit: async (payload) => {
        unmarkForeignHooks(payload)
        watchTransactions(payload)
        await onInit?.(payload)
        wrapStrategies(payload, opts)
      },
    }
  }
