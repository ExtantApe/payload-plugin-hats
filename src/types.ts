import type { Payload, PayloadRequest, TypedUser } from 'payload'

/**
 * One role an account can act in. `sensitive` hats need the second factor before switching into them.
 *
 * `hidden` hats aren't offered: they're left out of the switch and its Back to button, aren't picked for a switch that
 * names no hat, and a switch into one is refused like a hat the account doesn't hold. A session already wearing one
 * keeps it, and a plain sign-in still wears every role. Only a missing `hidden` or exactly `false` offers the hat; any
 * other value hides it.
 */
export type Hat = { id: string; label: string; sensitive?: boolean; hidden?: boolean }

/** Who is asking, passed to the site's two-step checks along with the target account. */
export type StepUpContext = {
  /** The account that actually signed in: the person (`via` when this session was switched in, else the account). */
  signedIn: HatsUser
  /** The linked set's id, or null when the target account is in none. */
  set: string | null
  /** The hat being switched into. */
  hat: string
}

/**
 * One line for the host's audit log, given to `audit` before the change it describes is committed. `actor` is the
 * acting account (null when server code linked accounts with no vetter), `via` the account that session signed in
 * with when it was switched, and `hat` the hat it wore.
 */
export type AuditEntry = {
  action: 'linked-trusted' | 'unlinked' | 'decoupled' | 'disabled'
  actor: string | null
  account: string
  via: string | null
  hat: string | null
  reason: string | null
  req: PayloadRequest
}

/** A user record as the plugin sees it. */
export type HatsUser = TypedUser & { id: string | number; email?: string | null; _sid?: string }

/** What the plugin knows about the request's session (also on `user._hats`, not enumerable). */
export type HatsState = {
  /** This session's Payload session id. */
  sid: string
  /** The hat worn, or null when the account wears all its roles (a plain sign-in). */
  hat: string | null
  /** The account that actually signed in, when this session was switched to from it. */
  via: string | null
  /** The linked set, when this session was switched into. */
  link: string | null
}

export type PageColors = { background?: string; text?: string; accent?: string; muted?: string }

export type HatsOptions = {
  /** Colors the plugin's own pages only. Color Theory's `pageColors(theme)` fits this option. */
  pageTheme?: { light?: PageColors; dark?: PageColors }
  /** The auth collection. Default `users`. */
  users?: string
  /**
   * The hats an account can wear, narrowest first, from its own roles. An account with one hat (or none) has
   * nothing to switch between. The last hat is the account's full set of roles.
   */
  hatsOf: (user: HatsUser) => Hat[]
  /**
   * The user as seen while wearing `hat`: return a copy with roles narrowed, so every access rule that reads roles
   * from `req.user` follows the hat. Never add a role the user doesn't have: the plugin refuses a result that
   * offers a hat the account doesn't hold.
   */
  wear: (user: HatsUser, hat: string) => HatsUser
  /** Who approves link requests. Default: nobody, so linking stays off until the site says who. */
  canApproveLinks?: (args: { req: PayloadRequest; user: HatsUser }) => boolean | Promise<boolean>
  /** The site's second factor, asked before switching into a sensitive hat. */
  stepUp?: {
    /** Whether the account has a second factor set up at all. May look it up (async), since it's often a hidden field. */
    available: (user: HatsUser, ctx: StepUpContext) => boolean | Promise<boolean>
    /**
     * Check a code for `user`. Resolve true only for a good code. The plugin allows 5 wrong codes per person and account
     * in 15 minutes before answering `tooMany`; keep your second factor's own limits for its other uses.
     */
    verify: (args: { req: PayloadRequest; user: HatsUser; code: string } & StepUpContext) => boolean | Promise<boolean>
    /** How long a good code is remembered, in minutes. Default 180 (three hours). */
    rememberMinutes?: number
    /**
     * What a good code is remembered for. `'account'` (default): the account it was given for, whichever hat. `'set'`:
     * every account in the same linked set, so one two-step per person; an account in no set is still remembered on
     * its own. `'hat'`: that account and that hat only, so another hat on the same account asks again, and so does
     * the same hat id on another account, linked or not. Any other value refuses to start.
     */
    rememberPer?: 'account' | 'set' | 'hat'
    /**
     * Called at the moment a switch is about to answer `needsCode` and no code came with the request, so a host that
     * sends its code (by email, say) sends it exactly then. Never called when the hat is already worn, a code is
     * remembered, or a code was given. If it throws, the switch is refused (`failed`, 500).
     */
    challenge?: (args: { req: PayloadRequest; user: HatsUser } & StepUpContext) => void | Promise<void>
  }
  /**
   * Decides whether a switch needs a code, in place of the hat's `sensitive` flag. Called with the account and hat
   * worn now (`from`, as narrowed) and the account and hat it would become (`to`, as it would be worn). Answer `true`
   * to ask for a code (unless one is remembered). Only an exact `false` skips the code: a throw or any other answer
   * asks. Default: the target hat's `sensitive` flag.
   */
  stepUpWhen?: (args: {
    req: PayloadRequest
    from: { user: HatsUser; hat: string | null }
    to: { user: HatsUser; hat: string }
  }) => boolean | Promise<boolean>
  /**
   * Who sees the switch. Default: anyone whose own account, or another account in their linked set, has more than
   * one hat. Switching is refused where the switch isn't shown.
   */
  showSwitch?: (args: { user: HatsUser; hats: Hat[]; linked: { user: HatsUser; hats: Hat[] }[] }) => boolean
  /**
   * A reason switching, linking and unlinking are refused right now (e.g. "Stop masquerading first."), or null to go ahead.
   * Only null (or undefined) goes ahead: any other answer, and a throw, refuses with 409 `blocked`.
   * The second argument names what is being asked for, so a host never has to work it out from the request's address.
   * A hook that takes only `req` keeps working.
   */
  blocked?: (req: PayloadRequest, info: { action: HatsAction }) => string | null | Promise<string | null>
  /**
   * Whether an account may be in a linked set at all. Answer exactly true to allow it: any other answer, and a throw,
   * is a no. Asked for both accounts when a link is requested, again when it is confirmed and approved, by
   * `linkTrusted`, and before a switch into another account. Leaving a set is never asked. Default: every account may.
   */
  canBeLinked?: (args: { req: PayloadRequest; user: HatsUser }) => boolean | Promise<boolean>
  /**
   * Who may control other people's accounts: list another account's set, take an account out of any set, dissolve a
   * set, and disable accounts. Answer exactly true to allow it: any other answer, and a throw, is a no. It is a
   * separate power from `canApproveLinks`. Default: nobody.
   */
  canControlAccounts?: (args: { req: PayloadRequest; user: HatsUser }) => boolean | Promise<boolean>
  /** What disabled means on the host. The plugin keeps no status of its own. */
  disable?: {
    /**
     * Marks one account disabled, in the host's own field. Write with the `req` given, so the change joins the
     * plugin's transaction. A throw refuses the call (`failed`, 500). Without it `disableAccount` and `disableAll`
     * are refused (`disableOff`).
     */
    apply?: (args: { req: PayloadRequest; account: HatsUser; reason: string | null }) => void | Promise<void>
    /**
     * Reads an account's status back. Exactly `false` means the account is in use and exactly `true` means disabled.
     * Any other answer, and a throw, is treated as disabled wherever that refuses something.
     */
    isDisabled: (user: HatsUser) => boolean | Promise<boolean>
    /**
     * Accounts that are never disabled through the plugin. Answer exactly `false` to leave an account open to it:
     * `true`, any other answer and a throw protect it, and a call that includes a protected account is refused whole.
     * Default: no account is protected.
     */
    protect?: (args: { req: PayloadRequest; actor: HatsUser; account: HatsUser }) => boolean | Promise<boolean>
  }
  /**
   * The host's audit log. Called once for each account a trusted link, an unlink, a decouple or a disable touches,
   * after the writes and before they are committed, and awaited. If it throws, the call is refused (`auditFailed`,
   * 500) and, where the database has transactions, undone. Write with the `req` given to join that transaction.
   * `onEvent` is separate and stays best effort.
   */
  audit?: (entry: AuditEntry) => void | Promise<void>
  /**
   * Rate limit for link requests: answer exactly true to allow this one. Anything else, a throw included, refuses it
   * ("Too many link requests. Try again later.").
   * Called with the acting account and the email it asked for, so a site can limit per person and per address.
   * Default: no limit beyond `maxLinked` and the one-set-per-account rule.
   */
  limit?: (args: { req: PayloadRequest; user: HatsUser; email: string }) => boolean | Promise<boolean>
  /** Most accounts in one linked set. Default 4. */
  maxLinked?: number
  /** Sends the link-confirmation email. Default: `payload.sendEmail`. */
  sendEmail?: (args: { payload: Payload; to: string; subject: string; text: string }) => Promise<unknown>
  /** The confirmation link for a token. Default: this site's `/api/hats/confirm?token=…`. */
  confirmURL?: (args: { req: PayloadRequest; token: string }) => string
  /** Called after anything the audit log should know: linking, approving, unlinking, switching, revoking. */
  onEvent?: (event: HatsEvent) => void | Promise<void>
  /**
   * Put the switch in the admin header. Default true. Pass an object to give the header switch plain text:
   * `hatHelp` (a helper line per hat id) and `accountTitles` (the heading of the current and of linked account groups).
   * Only text can go here, because Payload can't pass a function to a component named in the config. A site that
   * needs a function sets `adminSwitch: false` and registers its own wrapper around `HatSwitcher`.
   */
  adminSwitch?: boolean | { hatHelp?: Record<string, string>; accountTitles?: { current?: string; linked?: string } }
  /** Hours a confirmation link works. Default 24. */
  confirmHours?: number
  /**
   * How long a link request takes to answer, in milliseconds, whatever the address. The records and emails for a
   * request run within this time, so the answer arrives at the same moment whether or not the address has an
   * account. Work still running when it's up carries on after the answer, and is logged. Keep it above your slowest
   * email send, especially on hosts that stop work once a response is sent. Default 2000.
   */
  linkAnswerMs?: number
}

/** `'server'` on link events from `linkAccounts` and `approveLink`. Missing on events from the endpoints and the admin form. */
export type LinkSource = 'server'

export type HatsEvent =
  | { type: 'link-requested'; req: PayloadRequest; /** The asker's set. When the asker had none, this fires as the set is made, just before `link-confirmed`, and `req` is the confirming request. */ link: string; by: string; account: string; source?: LinkSource }
  | { type: 'link-confirmed'; payload: Payload; link: string; account: string; source?: LinkSource }
  | { type: 'link-approved'; req: PayloadRequest; link: string; account: string; by: string; source?: LinkSource }
  | { type: 'unlinked'; payload: Payload; link: string; account: string; by: string | null }
  | { type: 'switched'; req: PayloadRequest; from: string; to: string; hat: string; via: string; steppedUp: boolean }
  | { type: 'sessions-revoked'; payload: Payload; sessions: number; reason: string }
  | { type: 'decoupled'; payload: Payload; link: string; accounts: string[]; by: string }
  | { type: 'accounts-disabled'; payload: Payload; accounts: string[]; by: string; reason: string | null }
  | { type: 'linked-trusted'; payload: Payload; link: string; accounts: string[]; /** The account that vetted the link, or null for the host itself. */ by: string | null }
  | {
      type: 'sign-in-account'
      req: PayloadRequest
      /** The account the caller is acting as. */
      from: string
      /** The linked account `accountToSignIn` answered for. */
      account: string
      /** That account's own default hat, or null when it has no hats. */
      hat: string | null
      /** The account the caller signed in with. */
      via: string
      /** Whether that hat still needs a code. */
      needsStepUp: boolean
    }

/** What a call to the host's `blocked` hook is about. */
export type HatsAction = 'list' | 'link' | 'confirm' | 'unlink' | 'decouple' | 'disable' | 'switch' | 'signIn'

/** A refusal from the linked-accounts API: a stable `reason`, the HTTP status a route would answer, and English words. */
export type Refusal = { ok: false; status: number; reason: string; message: string }

type Optional = 'pageTheme' | 'stepUp' | 'stepUpWhen' | 'canApproveLinks' | 'blocked' | 'limit' | 'onEvent' | 'confirmURL' | 'canBeLinked' | 'disable' | 'canControlAccounts' | 'audit'
export type ResolvedHatsOptions = Required<Omit<HatsOptions, Optional>> & Pick<HatsOptions, Optional>

export const LINKS = 'hat-links'
export const MEMBERS = 'hat-members'
export const SESSIONS = 'hat-sessions'
export const REQUESTS = 'hat-requests'
