import { addDataAndFileToRequest, APIError, getFieldsToSign, jwtSign, type Endpoint, type PayloadRequest } from 'payload'
import { addSessionToUser, generateCookie } from 'payload/shared'

import { blockedBy, exactlyTrue } from './access.js'
import { runDecouple, runList, runUnlink } from './accounts.js'
import { checkLink, disabledState, exactId as exactAccountId, loadAccount, mayBeLinked, overFull, rowOf, rowsOf, setStands } from './linking.js'
import { cleanupSessions, isOffered, revokeSessions, revokeSid, sessionBySid, sharedLink, tombstone, wornHat } from './sessions.js'
import { memoryKey, needsStepUp, remembered } from './stepup.js'
import { CODE_SENDS, CODE_TRIES, SEND, stepUpTries, TRY } from './tries.js'
import { asPlugin, DISSOLVING, hashToken, hatsOptions, hatsStateOf, idOf, newToken, relId, removeWhere, safeName, tell, trackWork, unmarked, withMark } from './state.js'
import { LINKS, MEMBERS, REQUESTS, SESSIONS, type Hat, type HatsAction, type HatsUser, type Refusal, type ResolvedHatsOptions } from './types.js'

const json = (body: unknown, status = 200, cookies: string[] = []) => {
  const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  for (const c of cookies) headers.append('Set-Cookie', c)
  return new Response(JSON.stringify(body), { status, headers })
}
/** A refusal with a stable `reason`, so a site can show its own words for it (the English message is the fallback). */
export const refuse = (message: string, status = 403, reason?: string): never => {
  throw new APIError(message, status, reason ? { reason } : undefined, true)
}

/** The acting account, its full record (all roles, not the hat), and the session's hat state. */
export async function actor(req: PayloadRequest, noSession = 400, checkFirst = true, wayHome = false) {
  const opts = hatsOptions(req.payload)
  const user = req.user as HatsUser | null
  if (!user || user.collection !== opts.users) refuse('Sign in first.', 401, 'signIn')
  const state = hatsStateOf(user)
  if (!state) refuse('Switching needs a browser sign-in.', noSession, 'signIn')
  const full = await loadUser(req, String(user!.id))
  if (!full) refuse('Sign in first.', 401, 'signIn')
  const person = state!.via ?? String(user!.id)
  let home: { account: string; label: string; hat: string } | null = null
  // A switched session answers for the person who first signed in, so one the host has since disabled or marked a minor
  // gets nothing from the plugin's own endpoints. The switch and the sign-in read ask for themselves, so they pass false.
  if (checkFirst && person !== String(user!.id)) {
    const first = await loadUser(req, person)
    if (!first) refuse('That isn’t available for this account.', 403, 'notAvailable')
    if ((await disabledState(opts, req, first!)) !== 'no') refuse('That isn’t available for this account.', 403, 'notAvailable')
    if (!(await mayBeLinked(opts, req, first!))) {
      // A first signer the host rules out gets nothing but the way back to their own account, and only the menu read asks for it.
      const firstHats = opts.hatsOf(first!)
      const hat = firstHats[0]
      if (!wayHome || !hat || !isOffered(hat)) refuse('That isn’t available for this account.', 403, 'notAvailable')
      // No button when the switch home would ask for a code: the note has no code field, so the click could only fail.
      // This asks exactly what the switch asks, from the hat worn now and with any remembered code.
      const s = await sessionBySid(req.payload, state!.sid, req)
      const ownHats = opts.hatsOf(full!)
      const from = { user: user as HatsUser, hat: wornHat(ownHats, s)?.id ?? ownHats.at(-1)?.id ?? null }
      const setId = await membershipOf(req, person).then((m) => (m?.status === 'approved' ? idOf(m.link) : null))
      if ((await needsStepUp(opts, { req, from, target: first!, hats: firstHats, hat: hat! })) && !remembered(opts, s?.steppedUp, person, setId, hat!.id))
        refuse('That isn’t available for this account.', 403, 'notAvailable')
      home = { account: String(first!.id), label: labelOf(first!), hat: hat!.id }
    }
  }
  return { opts, user: user!, full: full!, state: state!, person, home }
}

export const loadUser = async (req: PayloadRequest, id: string) =>
  (await req.payload.findByID({ collection: hatsOptions(req.payload).users as never, id, depth: 0, overrideAccess: true, showHiddenFields: true, disableErrors: true, req })) as HatsUser | null

export const labelOf = (u: HatsUser) => String(u.email ?? u.id)

export async function members(req: PayloadRequest, link: string) {
  const { docs } = await req.payload.find({ collection: MEMBERS as never, where: { link: { equals: link } }, limit: 0, depth: 0, overrideAccess: true, pagination: false, req })
  return docs as unknown as { id: string; user: unknown; status: string }[]
}
export async function membershipOf(req: PayloadRequest, userId: string) {
  const { docs } = await req.payload.find({ collection: MEMBERS as never, where: { user: { equals: userId } }, limit: 1, depth: 0, overrideAccess: true, pagination: false, req })
  const row = (docs[0] as unknown as { id: string; link: unknown; user: unknown; status: string } | undefined) ?? null
  // Only a row for exactly this account: on MongoDB the text "null" can match a row whose account was cleared.
  return row && row.user != null && idOf(row.user) === userId ? row : null
}

/** The other approved accounts in the acting account's set, with their hats. */
async function linkedAccounts(req: PayloadRequest, userId: string) {
  const mine = await membershipOf(req, userId)
  if (mine?.status !== 'approved') return { link: null, linked: [] as { user: HatsUser; hats: Hat[] }[] }
  const link = idOf(mine.link)
  const linked: { user: HatsUser; hats: Hat[] }[] = []
  for (const m of await members(req, link)) {
    if (m.status !== 'approved' || idOf(m.user) === userId) continue
    const u = await loadUser(req, idOf(m.user))
    if (u) linked.push({ user: u, hats: hatsOptions(req.payload).hatsOf(u) })
  }
  return { link, linked }
}

/**
 * Whether the switch is shown (and so allowed). The site's `showSwitch` gets every hat, hidden ones included, with
 * their flags. The default counts only hats that are offered: more than one on this account, or on a linked account.
 * The hat worn now counts too when it's hidden, so a session on a hidden hat with one offered hat to go to can still
 * switch away. Without `hidden` anywhere this is the earlier rule exactly.
 */
export function showsSwitch(opts: ResolvedHatsOptions, args: { user: HatsUser; hats: Hat[]; linked: { user: HatsUser; hats: Hat[] }[] }, worn: string | null) {
  if (opts.showSwitch) return opts.showSwitch(args)
  const own = args.hats.filter(isOffered).length + (args.hats.some((h) => h.id === worn && !isOffered(h)) ? 1 : 0)
  return own > 1 || args.linked.some((l) => l.hats.filter(isOffered).length > 1)
}

export async function blockedReason(req: PayloadRequest, opts: ResolvedHatsOptions, action: HatsAction) {
  if (!opts.blocked) return
  const why = await blockedBy(() => opts.blocked!(req, { action }))
  if (why !== null) refuse(why, 409, 'blocked')
}

/** GET /api/hats: the switch menu for the acting account. */
const me: Endpoint = {
  path: '/hats',
  method: 'get',
  handler: async (req) => {
    if (!req.user) return json({ signedIn: false })
    const { opts, full, state, person, home } = await actor(req, 400, true, true)
    const hats = opts.hatsOf(full)
    if (home) {
      // The person who first signed in is ruled out from linking now: the menu holds only the way back to their own account.
      const worn = wornHat(hats, state.hat ? { hat: state.hat, via: state.via } : null) ?? hats.at(-1) ?? null
      return json({ signedIn: true, account: { id: full.id, label: labelOf(full) }, signedInAs: person, hat: worn?.id ?? null, hats: [], linked: [], link: null, set: [], canLink: false, showSwitch: false, maxLinked: opts.maxLinked, home })
    }
    const { link, linked } = await linkedAccounts(req, String(full.id))
    const worn = wornHat(hats, state.hat ? { hat: state.hat, via: state.via } : null) ?? hats.at(-1) ?? null
    const s = await sessionBySid(req.payload, state.sid, req)
    const mine = await membershipOf(req, String(full.id))
    const from = { user: req.user as HatsUser, hat: worn?.id ?? null }
    const setId = mine?.status === 'approved' ? idOf(mine.link) : null
    const asks = async (target: HatsUser, targetHats: Hat[], h: Hat, sameAccount: boolean) =>
      !(sameAccount && h.id === worn?.id) && (await needsStepUp(opts, { req, from, target, hats: targetHats, hat: h })) && !remembered(opts, s?.steppedUp, String(target.id), setId, h.id)
    // The set as this account may see it: an account nobody has confirmed yet stays hidden, so a request never
    // reveals whether an email has an account here.
    const set: { id: string | number; label: string; status: string; you: boolean }[] = []
    if (mine)
      for (const m of await members(req, idOf(mine.link))) {
        const you = idOf(m.user) === String(full.id)
        if (!you && m.status === 'requested') continue
        const u = you ? full : await loadUser(req, idOf(m.user))
        if (u) set.push({ id: u.id, label: labelOf(u), status: m.status, you })
      }
    return json({
      signedIn: true,
      account: { id: full.id, label: labelOf(full) },
      signedInAs: person,
      hat: worn?.id ?? null,
      // Only offered hats are sent. A hidden hat worn now is named in `wearing`, so the switch can say what's worn,
      // and is never a row. A linked account whose hats are all hidden isn't listed.
      ...(worn && !isOffered(worn) ? { wearing: { id: worn.id, label: worn.label } } : {}),
      hats: await Promise.all(hats.filter(isOffered).map(async (h) => ({ ...h, needsCode: await asks(full, hats, h, true) }))),
      linked: await Promise.all(
        linked
          .filter((l) => !l.hats.length || l.hats.some(isOffered))
          .map(async (l) => ({
            id: l.user.id,
            label: labelOf(l.user),
            hats: await Promise.all(l.hats.filter(isOffered).map(async (h) => ({ ...h, needsCode: await asks(l.user, l.hats, h, false) }))),
          })),
      ),
      link,
      set,
      canLink: Boolean(opts.canApproveLinks),
      showSwitch: showsSwitch(opts, { user: full, hats, linked }, worn?.id ?? null),
      maxLinked: opts.maxLinked,
    })
  },
}

/** What a switch came to. A refusal carries the endpoint's `reason` (`needsCode` included) and its English message. */
export type SwitchResult =
  | { ok: true; account: string; hat: string; /** The Set-Cookie value for the new session, or null when the hat changed on the same account. */ cookie: string | null }
  | { ok: false; status: number; reason: string; message: string }

/** The input of a switch: the same three fields the endpoint reads from its body. */
export type SwitchInput = { account?: unknown; hat?: unknown; code?: unknown }

/**
 * The one switch, shared by POST /api/hats/switch and `switchSession`, so the two can't drift. It acts only for
 * `req.user` and has no option that skips a check. Any failure, an error from a host hook included, is a refusal.
 */
export async function runSwitch(req: PayloadRequest, input: SwitchInput | null | undefined): Promise<SwitchResult> {
  try {
    return await switchCore(req, input ?? {})
  } catch (error) {
    if (error instanceof APIError) {
      const reason = (error.data as { reason?: unknown } | undefined)?.reason
      return { ok: false, status: error.status, reason: typeof reason === 'string' ? reason : 'failed', message: error.message }
    }
    req.payload?.logger?.warn({ err: error }, 'Hats: switch refused after an unexpected error')
    return { ok: false, status: 500, reason: 'failed', message: 'Switching didn’t work. Try again.' }
  }
}

/** The origins this site answers as: the one the request arrived on, and the configured server URL. */
function ownOrigins(req: PayloadRequest): string[] {
  const out: string[] = []
  for (const u of [req.url, req.payload?.config?.serverURL]) {
    try {
      if (u) out.push(new URL(u).origin)
    } catch {
      /* an unreadable address adds no origin, so a mismatch is refused */
    }
  }
  return out
}

/** The other origins the host told Payload to trust, by name: its `csrf` list and its `cors` origins. `*` names none. */
function listedOrigins(req: PayloadRequest): string[] {
  const { cors, csrf } = (req.payload?.config ?? {}) as { cors?: unknown; csrf?: unknown }
  const origins = (v: unknown): string[] => (Array.isArray(v) ? v.filter((o): o is string => typeof o === 'string' && o !== '*' && o !== '') : [])
  return [...origins(csrf), ...origins(Array.isArray(cors) ? cors : (cors as { origins?: unknown } | undefined)?.origins)]
}

/** Reads a header from a Headers instance or a plain object (any key case). Null for anything else, which is refused as cross-site. */
function headerReader(h: unknown): ((name: string) => string | null) | null {
  if (h instanceof Headers) return (name) => h.get(name)
  const proto = h && typeof h === 'object' ? Object.getPrototypeOf(h) : undefined
  if (proto !== Object.prototype && proto !== null) return null
  const entries = Object.entries(h as Record<string, unknown>)
  // Header values are strings (or lists of them, as Node gives them); a function or anything else means this isn't headers.
  const plain = (v: unknown) => v == null || typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))
  if (!entries.every(([, v]) => plain(v))) return null
  return (name) => {
    const hit = entries.find(([k]) => k.toLowerCase() === name)
    if (!hit) return null
    const v = hit[1]
    return Array.isArray(v) ? v.join(', ') : v == null ? null : String(v)
  }
}

/**
 * A switch, and a link, unlink or decouple through the endpoints, only comes from the site's own POST: any other
 * method, a foreign Origin or a Sec-Fetch-Site other than same-origin is refused. `what` names the action in the message.
 * `trusted` origins also pass: link, unlink and decouple give the ones the host listed in Payload's `csrf` and `cors`.
 */
function refuseCrossSite(req: PayloadRequest, what = 'Switching', trusted: string[] = []) {
  if (String(req.method ?? '').toUpperCase() !== 'POST') refuse(`${what} needs a POST from this site.`, 405, 'notPost')
  const header = headerReader(req.headers)
  if (!header) return refuse(`${what} must come from this site.`, 403, 'crossSite') // no headers to check, so no way to tell: refused
  const origin = header('origin')
  if (origin != null && trusted.includes(origin)) return
  if (origin != null && !ownOrigins(req).includes(origin)) refuse(`${what} must come from this site.`, 403, 'crossSite')
  const fetchSite = header('sec-fetch-site')
  if (fetchSite != null && fetchSite !== 'same-origin') refuse(`${what} must come from this site.`, 403, 'crossSite')
}

/**
 * What Payload's own login would turn an account away for: a lock that hasn't run out, or an email not yet confirmed
 * when the collection verifies emails. The switch and `accountToSignIn` both read it here, so they can't drift.
 */
export function loginBar(payload: PayloadRequest['payload'], opts: ResolvedHatsOptions, account: HatsUser): 'locked' | 'unverified' | null {
  const lockUntil = (account as { lockUntil?: unknown }).lockUntil
  if (lockUntil != null && new Date(lockUntil as string).getTime() > Date.now()) return 'locked'
  const auth = payload.collections[opts.users as never]!.config.auth
  if (auth.verify && (account as { _verified?: unknown })._verified === false) return 'unverified'
  return null
}

const TOO_MANY_CODES = 'Too many codes were tried for that account. Try again in a few minutes.'

async function switchCore(req: PayloadRequest, body: SwitchInput): Promise<SwitchResult> {
  refuseCrossSite(req)
  const { opts, full, state, person } = await actor(req, 400, false)
  await blockedReason(req, opts, 'switch')
  const current = String(full.id)
  const to = body.account == null || body.account === '' ? current : String(body.account)
  // Only an id exactly as the account has it. Anything else answers as an account that isn't linked, before any query.
  if (to !== current && !exactId(req, opts, body.account)) refuse('That account isn’t linked to this one.', 403, 'notLinked')

  let link: string | null = null
  if (to !== current) {
    link = await sharedLink(req.payload, current, to, req)
    if (!link) refuse('That account isn’t linked to this one.', 403, 'notLinked')
  }
  const target = to === current ? full : await loadUser(req, to)
  if (!target) refuse('That account isn’t linked to this one.', 403, 'notLinked')
  // Direct login refuses a locked or unverified account, so a switch into one is refused too.
  const bar = to === current ? null : loginBar(req.payload, opts, target!)
  if (bar === 'locked') refuse('That account is locked. Try again later.', 403, 'locked')
  if (bar === 'unverified') refuse('That account’s email isn’t confirmed yet.', 403, 'unverified')
  // An account the host calls disabled, or can't answer for, is never switched into, with or without a remembered code.
  const off = async (account: HatsUser | null = target) => !account || (await disabledState(opts, req, account)) !== 'no'
  if (await off()) refuse('That account is disabled.', 403, 'disabled')
  // An account the host says can't be in a set can't be switched into either, whatever its row says.
  // The same check covers the signed-in account, and a disabled one on either side, so a switch can't go where linking wouldn't.
  if (to !== current || person !== current) {
    // Whoever first signed in counts too: a person the host has since disabled can't keep moving between accounts,
    // or changing hats inside the account they switched into.
    const first = person === current ? null : await loadUser(req, person)
    if (person !== current && !first) refuse('Switching isn’t available for that account.', 403, 'notAvailable')
    for (const who of first ? [first, full, target!] : [full, target!]) {
      // Going back to the account the person first signed in with is the way out, so that account's own link rule doesn't apply to it.
      const home = to === person && (who === first || who === target)
      if ((await disabledState(opts, req, who)) !== 'no' || (!home && !(await mayBeLinked(opts, req, who)))) refuse('Switching isn’t available for that account.', 403, 'notAvailable')
    }
  }
  const { linked } = await linkedAccounts(req, current)
  const s = await sessionBySid(req.payload, state.sid, req)
  const ownHats = opts.hatsOf(full)
  const fromHat = wornHat(ownHats, s)?.id ?? ownHats.at(-1)?.id ?? null
  if (!showsSwitch(opts, { user: full, hats: ownHats, linked }, fromHat)) refuse('Switching isn’t available for this account.', 403, 'notAvailable')

  const hats = opts.hatsOf(target!)
  const picked = typeof body.hat === 'string' ? hats.find((h) => h.id === body.hat) : to === current ? undefined : hats[0]
  // A hidden hat is refused the same way as one the account doesn't hold, whether it was named or would be the
  // default. With no hat named, a linked switch goes to the account's narrowest hat only when that hat is offered: it
  // never moves up to a wider one, so the caller names a hat instead.
  const hat = picked && isOffered(picked) ? picked : undefined
  if (!hat) refuse('Choose one of that account’s hats.', 400, 'chooseHat')

  const nowWearing = to === current ? (wornHat(hats, s) ?? hats.at(-1))!.id : null
  const steppedUp = { ...(s?.steppedUp ?? {}) }
  let gaveCode = false
  const setId = (await membershipOf(req, to).then((m) => (m?.status === 'approved' ? idOf(m.link) : null))) ?? null
  const from = { user: req.user as HatsUser, hat: fromHat }
  if (hat!.id !== nowWearing && (await needsStepUp(opts, { req, from, target: target!, hats, hat: hat! })) && !remembered(opts, steppedUp, to, setId, hat!.id)) {
    if (!opts.stepUp) refuse('This site has no second factor for switching up.', 403, 'noSecondFactor')
    // Only an exact `true` passes either check; a truthy answer such as `{ valid: false }`, or a thrown error, is a no.
    const stepUp = opts.stepUp!
    const ctx = { signedIn: (person === current ? full : await loadUser(req, person)) ?? full, set: setId, hat: hat!.id }
    if (!(await exactlyTrue(() => stepUp.available(target!, ctx)))) refuse('Set up two-step sign-in on that account first.', 403, 'setUpTwoStep')
    // Wrong codes are counted per person who signed in and per account, in the database, so they hold across sessions
    // and server instances. After CODE_TRIES in TRIES_MINUTES the switch answers tooMany, a good code included, and no
    // code is sent. A count that can't be read or written refuses the switch.
    const tries = stepUpTries(req.payload, person, to)
    if ((await tries.count(TRY)) >= CODE_TRIES) refuse(TOO_MANY_CODES, 429, 'tooMany')
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (!code) {
      // The one moment a code is needed and none came: a host that sends its code does it here, at most CODE_SENDS
      // times in TRIES_MINUTES. Past that nothing is sent, and the answer is the same needsCode, so a code sent a
      // moment ago can still be typed.
      if (typeof stepUp.challenge === 'function') {
        const sent = await tries.add(SEND)
        if (sent.total > CODE_SENDS) {
          await tries.drop(sent.id)
          req.payload.logger.info({ msg: 'Hats: a step-up code was asked for too often; none was sent this time' })
        } else {
          try {
            await unmarked(req, () => stepUp.challenge!({ req, user: target!, ...ctx }))
          } catch (error) {
            // A send that failed isn't counted.
            await tries.drop(sent.id).catch(() => undefined)
            req.payload.logger.error({ msg: `Hats: stepUp.challenge failed (${safeName(error)})` })
            refuse('Switching didn’t work. Try again.', 500, 'failed')
          }
        }
      }
      return { ok: false, status: 401, reason: 'needsCode', message: 'Enter a code from that account’s authenticator app.' }
    }
    // Counted before the check, so tries that arrive together can't all pass the count before any is written.
    const tried = await tries.add(TRY)
    if (tried.total > CODE_TRIES) {
      await tries.drop(tried.id)
      refuse(TOO_MANY_CODES, 429, 'tooMany')
    }
    if (!(await exactlyTrue(() => stepUp.verify({ req, user: target!, code, ...ctx })))) refuse('That code didn’t work. Try a new one.', 403, 'wrongCode')
    await tries.clear(TRY)
    const key = memoryKey(opts, to, setId, hat!.id)
    if (key !== null) steppedUp[key] = new Date().toISOString()
    gaveCode = true
  }

  const users = req.payload.collections[opts.users as never]!.config
  if (to === current) {
    await asPlugin(req, async () => {
      if (s) await req.payload.update({ collection: SESSIONS as never, id: s.id, data: { hat: hat!.id, steppedUp } as never, overrideAccess: true, req })
      else await req.payload.create({ collection: SESSIONS as never, data: { sid: state.sid, user: current, hat: hat!.id, steppedUp, expiresAt: expiry(users.auth.tokenExpiration) } as never, overrideAccess: true, req })
    })
    await opts.onEvent?.({ type: 'switched', req, from: current, to, hat: hat!.id, via: person, steppedUp: gaveCode })
    return { ok: true, account: to, hat: hat!.id, cookie: null }
  }

  // Another account: a fresh Payload session for it, then this one ends.
  const own = person === to
  const { sid } = await addSessionToUser({ collectionConfig: users, payload: req.payload, req, user: target as never })
  if (!sid) refuse('Switching accounts needs Payload sessions (auth.useSessions).', 500, 'noSessions')
  await asPlugin(req, () =>
    req.payload.create({
      collection: SESSIONS as never,
      data: { sid, user: to, via: own ? null : person, link: own ? null : link, hat: hat!.id, steppedUp, expiresAt: expiry(users.auth.tokenExpiration) } as never,
      overrideAccess: true,
      req,
    }),
  )
  // The account can be disabled between the check above and the session just made. Read again, and end the new
  // session if so, so a switch and a disable at the same moment never leave a session behind.
  if (await off(await loadUser(req, to))) {
    await revokeSessions(req.payload, { sid: { equals: sid } }, 'account disabled', req)
    refuse('That account is disabled.', 403, 'disabled')
  }
  await revokeSid(req.payload, current, state.sid, req)
  if (s) await tombstone(req.payload, s.id, req)
  else
    await asPlugin(req, () =>
      req.payload.create({ collection: SESSIONS as never, data: { sid: state.sid, user: current, revokedAt: new Date().toISOString(), expiresAt: expiry(users.auth.tokenExpiration) } as never, overrideAccess: true, req }),
    )
  await cleanupSessions(req.payload, req).catch((err) => req.payload.logger.warn({ err }, 'Hats: session clean-up skipped'))
  const { token } = await jwtSign({
    fieldsToSign: getFieldsToSign({ collectionConfig: users, email: String(target!.email ?? ''), sid, user: target as never }),
    secret: req.payload.secret,
    tokenExpiration: users.auth.tokenExpiration,
  })
  const cookie = generateCookie<string>({
    name: `${req.payload.config.cookiePrefix}-token`,
    value: token,
    path: '/',
    httpOnly: true,
    secure: users.auth.cookies.secure,
    sameSite: typeof users.auth.cookies.sameSite === 'string' ? users.auth.cookies.sameSite : 'Lax',
    domain: users.auth.cookies.domain ?? undefined,
    expires: new Date(Date.now() + users.auth.tokenExpiration * 1000),
    returnCookieAsObject: false,
  })
  await opts.onEvent?.({ type: 'switched', req, from: current, to, hat: hat!.id, via: person, steppedUp: gaveCode })
  return { ok: true, account: to, hat: hat!.id, cookie }
}

/**
 * POST /api/hats/switch { account?, hat, code? }: wear another hat, on this account or another approved account in
 * the same set. A sensitive hat needs that account's second factor unless it was given here recently.
 */
const switchHat: Endpoint = {
  path: '/hats/switch',
  method: 'post',
  handler: async (req) => {
    await addDataAndFileToRequest(req)
    const result = await runSwitch(req, (req.data ?? {}) as SwitchInput)
    if (result.ok) return json({ ok: true, account: result.account, hat: result.hat, reload: true }, 200, result.cookie ? [result.cookie] : [])
    if (result.reason === 'needsCode') return json({ ok: false, needsCode: true, reason: 'needsCode', message: result.message }, 401)
    return refuse(result.message, result.status, result.reason)
  },
}

const expiry = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString()

const SENT =
  'If that address belongs to an account that can be linked, we’ve emailed it a link to confirm. Once it’s confirmed, we’ll email you to confirm from your side, and then an administrator reviews the link.'

const confirmLink = async (req: PayloadRequest, opts: ResolvedHatsOptions, token: string) =>
  opts.confirmURL ? String(await unmarked(req, () => opts.confirmURL!({ req, token }))) : `${new URL(req.url ?? 'http://localhost').origin}${req.payload.config.routes.api}/hats/confirm?token=${token}`

/** Open link requests one account may have at once. Counted the same whatever the addresses were. */
const pendingCap = (opts: ResolvedHatsOptions) => opts.maxLinked * 2

/**
 * POST /api/hats/link { email }: ask to link the acting account with another. The person asking learns nothing
 * about the address: the answer, the time it takes, their own email, the records they can read and the records
 * written for them are the same whether or not it has an account, whatever state that account is in. Only the
 * other account hears about it, and nothing changes on the asker's side until that account confirms.
 */
/** What a request's unique `holds` is: the account invited, or a value of its own that holds nothing. */
const holdFor = (account: HatsUser | null) => (account ? `account:${String(account.id)}` : `none:${newToken()}`)

/** What a link request came to. The answer is the same whatever the address, so it says nothing about it. */
export type LinkRequestResult = { ok: true; reason: 'linkSent'; message: string } | Refusal

/** Turns the refusals a core throws into a result, so the exported functions never throw for one. */
export async function asResult<T extends { ok: true }>(req: PayloadRequest, what: string, run: () => Promise<T>): Promise<T | Refusal> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof APIError) {
      const reason = (error.data as { reason?: unknown } | undefined)?.reason
      return { ok: false, status: error.status, reason: typeof reason === 'string' ? reason : 'failed', message: error.message }
    }
    req.payload?.logger?.warn({ err: error }, `Hats: ${what} refused after an unexpected error`)
    return { ok: false, status: 500, reason: 'failed', message: 'That didn’t work. Try again.' }
  }
}

/**
 * The one link request, shared by POST /api/hats/link and `requestLink`. It acts only for `req.user`, has no option
 * that skips a check, and never throws for a refusal.
 */
export const runRequestLink = (req: PayloadRequest, input: { email?: unknown } | null | undefined): Promise<LinkRequestResult> => asResult(req, 'a link request', () => linkCore(req, input ?? {}))

async function linkCore(req: PayloadRequest, input: { email?: unknown }): Promise<{ ok: true; reason: 'linkSent'; message: string }> {
    const { opts, full } = await actor(req, 401)
    await blockedReason(req, opts, 'link')
    if (!opts.canApproveLinks) refuse('Linking accounts isn’t turned on here.', 403, 'linkingOff')
    const email = String(typeof input.email === 'string' ? input.email : '').trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) refuse('Enter the other account’s email address.', 400, 'enterEmail')
    // Refused unless the site's limit answers exactly true (a throw, false or any other answer is a no): nothing is recorded or sent.
    if (opts.limit && !(await exactlyTrue(() => opts.limit!({ req, user: full, email })))) refuse('Too many link requests. Try again later.', 429, 'tooMany')
    const me = String(full.id)
    const now = new Date()

    // Everything up to here depends only on the asker and what they typed. From here on the answer waits for the
    // same fixed time whatever happens, so how long the work takes says nothing about the address.
    const answer = new Promise<void>((resolve) => setTimeout(resolve, opts.linkAnswerMs))

    await asPlugin(req, async () => {
      // Requests nobody confirmed in time don't hold anyone up.
      // Best effort: what isn't removed now goes on a later request, and the request goes on either way.
      for (const swept of [
        await req.payload.delete({ collection: MEMBERS as never, where: { and: [{ status: { equals: 'requested' } }, { tokenExpires: { less_than: now.toISOString() } }] }, overrideAccess: true, showHiddenFields: true, req }),
        await req.payload.delete({ collection: REQUESTS as never, where: { expiresAt: { less_than: now.toISOString() } }, overrideAccess: true, req }),
      ])
        if ((swept as { errors?: unknown[] }).errors?.length) req.payload.logger.warn({ msg: 'Hats: some expired link requests were not removed; a later request retries' })
    })
    const mine = await membershipOf(req, me)
    const set = mine ? idOf(mine.link) : null
    // The asker's side of the shared check, with one seat kept for the account they named. It depends only on the
    // asker, so its answer says nothing about the address.
    const own = await checkLink(req.payload, opts, { req, set, members: mine ? [full] : [], joining: mine ? [] : [full], slots: 1 })
    if (!own.ok) {
      await answer
      refuse(own.message, own.status, own.reason)
    }
    const open = await req.payload.count({ collection: REQUESTS as never, where: { requestedBy: { equals: me } }, overrideAccess: true, req })
    if (open.totalDocs >= pendingCap(opts)) {
      await answer
      refuse('Too many link requests. Try again later.', 429, 'tooMany')
    }

    const work = async () => {
      const { docs } = await req.payload.find({ collection: opts.users as never, where: { email: { equals: email } }, limit: 1, depth: 0, overrideAccess: true, pagination: false, req })
      const found = docs[0] as HatsUser | undefined
      // The whole shared check, now with the account named: one that is already linked, disabled or not allowed in a
      // set gets no invitation, and the asker sees what they see for any address.
      let target = found && String(found.id) !== me && (await checkLink(req.payload, opts, { req, set, members: mine ? [full] : [], joining: mine ? [found] : [full, found] })).ok ? found : null
      // One record for every request, with the same fields. Only a real invitation's token can ever be used.
      const token = newToken()
      const hours = opts.confirmHours
      const hold = holdFor(null)
      const request = (await asPlugin(req, () =>
        req.payload.create({
          collection: REQUESTS as never,
          data: { requestedBy: relId(req.payload, opts.users, full.id), account: null, holds: hold, tokenHash: hashToken(token), expiresAt: new Date(now.getTime() + hours * 3_600_000).toISOString(), link: mine ? idOf(mine.link) : null } as never,
          overrideAccess: true,
          req,
        }),
      )) as { id: string }
      // The asker's own note is the same every time and leaves the address out, so it can't tell them anything. It
      // goes before anything that depends on the address (looking it up, checking its set, claiming it), so the
      // work done before it, and when it arrives, is the same for a real address and a made-up one.
      try {
        await opts.sendEmail({
          payload: req.payload,
          to: String(full.email),
          subject: 'You asked to link an account',
          text: `You asked to link ${labelOf(full)} with another account, so one person can switch between them.\n\nIf the address you entered belongs to an account that can be linked, we’ve emailed it a link to confirm within ${hours} hours. Once it’s confirmed, we’ll email you a link to confirm from your side, and then an administrator reviews the link. If nobody confirms, nothing is linked.\n\nIf you didn’t ask for this, change your password.`,
        })
      } catch (err) {
        req.payload.logger.warn({ err }, 'Hats: link request note not sent')
      }
      // One open invitation per account, from anyone, so nobody can fill an inbox with them. The database holds the
      // rule: `holds` is unique, so of requests arriving together only one can claim the account. Every request makes
      // the same two writes (a request with no account to claim rewrites its own hold), and any failure to claim
      // means no invitation, so the asker sees the same thing either way.
      const claim = target ? { account: relId(req.payload, opts.users, target.id), holds: holdFor(target) } : { holds: hold }
      const claimed = await asPlugin(req, () => req.payload.update({ collection: REQUESTS as never, id: request.id, data: claim as never, overrideAccess: true, req })).then(
        () => true,
        () => false,
      )
      if (!claimed) target = null
      if (!target) return
      try {
        await opts.sendEmail({
          payload: req.payload,
          to: String(target.email),
          subject: 'Confirm linking your accounts',
          text: `Someone signed in as ${labelOf(full)} asked to link that account with ${labelOf(target)}, so one person can switch between them.\n\nIf that was you, confirm here within ${hours} hours:\n${await confirmLink(req, opts, token)}\n\nIf it wasn’t you, ignore this email: nothing is linked without it.`,
        })
      } catch (err) {
        // The invitation never arrived, so its token must never work.
        req.payload.logger.warn({ err }, 'Hats: link invitation not sent')
        await asPlugin(req, () => req.payload.update({ collection: REQUESTS as never, id: request.id, data: { account: null, holds: holdFor(null), tokenHash: null } as never, overrideAccess: true, req }))
        return
      }
      // With no set yet, the event waits for confirmation, when the set exists, so `link` is always a real set.
      if (mine) await tell(req.payload, req, { type: 'link-requested', req, link: idOf(mine.link), by: me, account: String(target.id) })
    }
    let finished = false
    const done = work()
      .catch((err) => req.payload.logger.warn({ err }, 'Hats: link request not finished'))
      .finally(() => {
        finished = true
      })
    trackWork(done)
    await answer
    if (!finished) void done.then(() => req.payload.logger.info('Hats: a link request finished after its answer. Raise linkAnswerMs if this repeats.'))
    return { ok: true, reason: 'linkSent', message: SENT }
}

const requestLink: Endpoint = {
  path: '/hats/link',
  method: 'post',
  handler: async (req) => {
    refuseCrossSite(req, 'Linking', listedOrigins(req))
    await addDataAndFileToRequest(req)
    const result = await runRequestLink(req, (req.data ?? {}) as { email?: unknown })
    if (result.ok) return json(result, 202)
    return refuse(result.message, result.status, result.reason)
  },
}


const defaultPageStyles = `body{font:1rem/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#222;background:#fff}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:1px solid #333;background:#222;color:#fff;cursor:pointer}button:focus-visible{outline:3px solid #c60;outline-offset:2px}@media (prefers-color-scheme:dark){body{color:#eee;background:#111}button{background:#eee;color:#111;border-color:#eee}}`

const pageColor = (value: unknown) =>
  typeof value === 'string' && /^#[0-9a-f]{3}$|^#[0-9a-f]{6}$/i.test(value) ? value : undefined

type PagePalette = { background: string; text: string; accent: string }

// One palette. Any invalid value sends the whole palette to its fallback, so a bad value can't pair a host color with a default.
function pagePalette(colors: unknown, fallback: PagePalette): PagePalette {
  const o = colors && typeof colors === 'object' ? (colors as Record<string, unknown>) : {}
  const given = [o.background, o.text, o.accent]
  if (given.some((v) => v !== undefined && pageColor(v) === undefined)) return fallback
  return { background: pageColor(given[0]) ?? fallback.background, text: pageColor(given[1]) ?? fallback.text, accent: pageColor(given[2]) ?? fallback.accent }
}

function themedPageStyles(theme: NonNullable<ResolvedHatsOptions['pageTheme']>) {
  const lightPalette = pagePalette(theme.light, { background: '#fff', text: '#222', accent: '#222' })
  const darkPalette = pagePalette(theme.dark, lightPalette)
  const vars = (p: PagePalette) => `--bg:${p.background};--ink:${p.text};--accent:${p.accent}`
  const light = vars(lightPalette)
  const dark = vars(darkPalette)
  // Only ask for dark browser controls when the dark palette really differs from the light one.
  const scheme = dark !== light ? 'color-scheme:light dark;' : ''
  return `:root{${scheme}${light}}body{font:1rem/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:var(--ink);background:var(--bg)}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:1px solid #333;background:var(--accent);border-color:var(--accent);color:var(--bg);cursor:pointer}button:focus-visible{outline:3px solid var(--ink);outline-offset:2px}@media (prefers-color-scheme: dark){:root{${dark}}}`
}

const makePage = (theme?: ResolvedHatsOptions['pageTheme']) => {
  const styles = theme && typeof theme === 'object' && !Array.isArray(theme) ? themedPageStyles(theme) : defaultPageStyles
  return (title: string, body: string, status = 200) =>
    new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>${styles}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`,
      { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } },
    )
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** GET /api/hats/confirm?token=…: a button, so a mail scanner opening the link doesn't confirm anything. */
const confirmPage = (page: ReturnType<typeof makePage>): Endpoint => ({
  path: '/hats/confirm',
  method: 'get',
  handler: async (req) => {
    const token = new URL(req.url ?? 'http://localhost').searchParams.get('token') ?? ''
    return page(
      'Link your accounts',
      `<p>Confirm that this account belongs to the person who asked to link it. An administrator reviews the link before it works.</p><form method="post"><input type="hidden" name="token" value="${esc(token)}"><button type="submit">Confirm</button></form>`,
    )
  },
})

/** POST /api/hats/confirm (form or JSON { token }). */
const confirm = (page: ReturnType<typeof makePage>): Endpoint => ({
  path: '/hats/confirm',
  method: 'post',
  handler: async (req) => {
    let token = ''
    const type = req.headers.get('content-type') ?? ''
    if (type.includes('application/x-www-form-urlencoded') && req.text) token = new URLSearchParams(await req.text()).get('token') ?? ''
    else {
      await addDataAndFileToRequest(req)
      token = String((req.data as { token?: unknown } | undefined)?.token ?? '')
    }
    const bad = () => page('That link didn’t work', '<p>It may have expired or been used already. Ask again from your account page.</p>', 400)
    if (!token) return bad()
    const opts = hatsOptions(req.payload)
    // A confirmation is a write, so the host's `blocked` is asked. A refusal leaves the token unused.
    const why = opts.blocked ? await blockedBy(() => opts.blocked!(req, { action: 'confirm' })) : null
    if (why !== null) return page('Not right now', `<p>${esc(why)}</p>`, 409)
    const hash = hashToken(token)
    const thanks = () => page('Confirmed', '<p>Thanks. Once every account in the link is confirmed, an administrator reviews it. You can close this page.</p>')

    // The asker confirming their own side, after the other account confirmed.
    const { docs } = await req.payload.find({ collection: MEMBERS as never, where: { tokenHash: { equals: hash } }, limit: 1, depth: 0, overrideAccess: true, showHiddenFields: true, pagination: false, req })
    const m = docs[0] as unknown as { id: string; link: unknown; user: unknown; status: string; tokenExpires?: string } | undefined
    if (m) {
      if (m.status !== 'requested' || !m.tokenExpires || new Date(m.tokenExpires).getTime() < Date.now()) return bad()
      const self = await loadUser(req, idOf(m.user))
      if (!self || !(await checkLink(req.payload, opts, { req, set: idOf(m.link), members: [self], joining: [] })).ok) return bad()
      try {
        await asPlugin(req, () =>
          req.payload.update({ collection: MEMBERS as never, id: m.id, data: { status: 'confirmed', confirmedAt: new Date().toISOString(), tokenHash: null, tokenExpires: null } as never, overrideAccess: true, req }),
        )
      } catch {
        return bad() // the row went a moment ago: the set was dissolved or the account taken out
      }
      await tell(req.payload, req, { type: 'link-confirmed', payload: req.payload, link: idOf(m.link), account: idOf(m.user) })
      return thanks()
    }

    // The invited account confirming a request. The token works once: the request is deleted before anything else.
    const found = await req.payload.find({ collection: REQUESTS as never, where: { tokenHash: { equals: hash } }, limit: 1, depth: 0, overrideAccess: true, pagination: false, req })
    const r = found.docs[0] as unknown as { id: string; requestedBy: unknown; account?: unknown; expiresAt: string; link?: string | null } | undefined
    if (!r || r.account == null || new Date(r.expiresAt).getTime() < Date.now()) return bad()
    let gone: unknown
    try {
      gone = await asPlugin(req, () => req.payload.delete({ collection: REQUESTS as never, where: { and: [{ id: { equals: r.id } }, { tokenHash: { equals: hash } }] }, overrideAccess: true, req }))
    } catch {
      return bad() // the same token confirmed at the same moment: the other confirmation has it
    }
    if ((gone as { docs?: unknown[] }).docs?.length !== 1) return bad()
    const by = idOf(r.requestedBy)
    const account = idOf(r.account)
    if (by === account) return bad()
    const asker = await loadUser(req, by)
    const invited = await loadUser(req, account)
    if (!asker || !invited) return bad()
    const mine = await membershipOf(req, by)
    const existing = mine ? idOf(mine.link) : null
    // The invitation was for the asker's set as it was then. A set the asker started since, from another of their own
    // requests, is still theirs; any other change (they joined or left a set) needs a new request.
    const was = r.link ? String(r.link) : null
    if (existing !== was) {
      const started = was === null && existing ? ((await req.payload.findByID({ collection: LINKS as never, id: existing, depth: 0, overrideAccess: true, disableErrors: true, req })) as { requestedBy?: unknown } | null) : null
      if (!started || idOf(started.requestedBy) !== by) return bad()
    }
    // The shared check again, on what is true now: either account may have been linked, disabled or ruled out since.
    if (!(await checkLink(req.payload, opts, { req, set: existing, members: mine ? [asker] : [], joining: mine ? [invited] : [asker, invited] })).ok) return bad()

    const made: { link?: string; rows: string[]; own?: string } = { rows: [] }
    try {
      await asPlugin(req, async () => {
        const link = existing ?? String((await req.payload.create({ collection: LINKS as never, data: { requestedBy: relId(req.payload, opts.users, by), label: `Started by ${labelOf(asker)}` } as never, overrideAccess: true, req })).id)
        if (!existing) made.link = link
        const now = new Date()
        const row = await req.payload.create({
          collection: MEMBERS as never,
          data: { link: relId(req.payload, LINKS, link), user: relId(req.payload, opts.users, account), status: 'confirmed', confirmedAt: now.toISOString(), addedBy: relId(req.payload, opts.users, by) } as never,
          overrideAccess: true,
          req,
        })
        made.rows.push(String(row.id))
        if (!mine) {
          // The asker confirms from their own email too, now that the other account has said yes.
          const own = newToken()
          const hours = opts.confirmHours
          const ownRow = await req.payload.create({
            collection: MEMBERS as never,
            data: { link: relId(req.payload, LINKS, link), user: relId(req.payload, opts.users, by), status: 'requested', tokenHash: hashToken(own), tokenExpires: new Date(now.getTime() + hours * 3_600_000).toISOString(), addedBy: relId(req.payload, opts.users, by) } as never,
            overrideAccess: true,
            req,
          })
          made.rows.push(String(ownRow.id))
          made.own = own
        }
      })
      // Two confirmations into one set can both pass the check a moment apart. Each reads the set again after its
      // write and takes its own rows back if the set is over the limit.
      if (await overFull(req.payload, opts, existing ?? made.link!, req)) throw new Error('Hats: the set filled up while this confirmation was being written')
      // The asker's set can be dissolved, or the asker taken out of it, between the check and the write. Then the
      // row just written hangs on nothing, and it is taken back.
      if (!(await setStands(req.payload, existing ?? made.link!, mine ? by : null, req))) throw new Error('Hats: the set was dissolved while this confirmation was being written')
      // The site's own callbacks run after the plugin's writes, with its mark off the request.
      if (made.own) {
        const own = made.own
        const hours = opts.confirmHours
        await opts.sendEmail({
          payload: req.payload,
          to: String(asker.email),
          subject: 'Confirm linking your accounts',
          text: `${labelOf(invited)} agreed to link with ${labelOf(asker)}, so one person can switch between them.\n\nConfirm from your side here within ${hours} hours:\n${await confirmLink(req, opts, own)}\n\nIf you didn’t ask for this, ignore this email: nothing is linked without it.`,
        })
      }
    } catch (error) {
      // Someone linked one of these accounts a moment ago, or the email didn't go: undo what this made.
      req.payload.logger.warn({ err: error }, 'Hats: link confirmation not recorded')
      await withMark(req, DISSOLVING, () =>
        asPlugin(req, async () => {
          for (const id of made.rows) await removeWhere(req.payload, { collection: MEMBERS as never, where: { id: { equals: id } }, overrideAccess: true, req })
          if (made.link) await removeWhere(req.payload, { collection: LINKS as never, where: { id: { equals: made.link } }, overrideAccess: true, req })
        }),
      ).catch((err) => req.payload.logger.warn({ err }, 'Hats: link confirmation clean-up skipped'))
      return bad()
    }
    // The records are written by now, so a handler that fails can't undo or block them: it's logged and skipped.
    if (made.link) await tell(req.payload, req, { type: 'link-requested', req, link: made.link, by, account })
    await tell(req.payload, req, { type: 'link-confirmed', payload: req.payload, link: existing ?? made.link!, account })
    return thanks()
  },
})

/** Whether `v` is an account id written the one way the users collection writes its ids. */
export function exactId(req: PayloadRequest, opts: ResolvedHatsOptions, v: unknown): boolean {
  if (typeof v !== 'string' && typeof v !== 'number') return false
  const s = String(v)
  const type = (req.payload.collections as Record<string, { customIDType?: string } | undefined>)[opts.users]?.customIDType ?? req.payload.db.defaultIDType
  if (type === 'number') return /^(0|-?[1-9]\d{0,15})$/.test(s) && Number.isSafeInteger(Number(s))
  return typeof v === 'string' && s.length > 0 && s.length <= 256 && s.trim() === s
}

/**
 * POST /api/hats/unlink { account? }: take an account (default: the acting one) out of the set. Self-serve, at once.
 * Taking another account out needs an approved account in the same set, or any account in it while nobody is
 * approved yet, or a controller.
 */
const unlink: Endpoint = {
  path: '/hats/unlink',
  method: 'post',
  handler: async (req) => {
    refuseCrossSite(req, 'Unlinking', listedOrigins(req))
    await addDataAndFileToRequest(req)
    const result = await runUnlink(req, (req.data ?? {}) as { account?: unknown })
    if (result.ok) return json(result)
    return refuse(result.message, result.status, result.reason)
  },
}

/** GET /api/hats/accounts[?of=<account>]: the acting account's linked accounts, or another account's for a controller. */
const accounts: Endpoint = {
  path: '/hats/accounts',
  method: 'get',
  handler: async (req) => {
    const result = await runList(req, { of: new URL(req.url ?? 'http://localhost').searchParams.get('of') })
    if (result.ok) return json(result)
    return refuse(result.message, result.status, result.reason)
  },
}

/** POST /api/hats/decouple { account? }: dissolve the whole set that account (default: the acting one) is in. Every account stays whole. */
const decouple: Endpoint = {
  path: '/hats/decouple',
  method: 'post',
  handler: async (req) => {
    refuseCrossSite(req, 'Dissolving a set', listedOrigins(req))
    await addDataAndFileToRequest(req)
    const result = await runDecouple(req, (req.data ?? {}) as { account?: unknown })
    if (result.ok) return json(result)
    return refuse(result.message, result.status, result.reason)
  },
}

export function hatEndpoints(theme?: ResolvedHatsOptions['pageTheme']): Endpoint[] {
  const page = makePage(theme)
  return [me, switchHat, requestLink, confirmPage(page), confirm(page), unlink, accounts, decouple]
}
export { revokeSessions }
