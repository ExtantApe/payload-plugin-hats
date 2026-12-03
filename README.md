# payload-plugin-hats

Linked accounts and role hats for Payload. One person links their accounts and switches between them, and an account with several roles acts in one at a time. Switching up into a sensitive role asks for a second factor.

**Status:** early, 0.x. All 446 tests pass. The server ones run against a real Payload 3.92 and MongoDB, with made-up roles and a fake second factor. The redesigned switch has unit tests for its order, gating, button markup, code screen and focus targets, and was run in a browser at 390 and 1280 px wide on a local copy of a site with made-up accounts: keyboard open, Escape, the focus trap, Cancel back to the hat, a one-tap switch and the note after it (that browser run was before the button and note changes below, and wasn't repeated). A real authenticator code wasn't tried with the new switch; the server refused the made-up code, as it should. It isn't in use on any site yet.

## What it does

- **Linked accounts.** Up to 4 accounts per person. Linking needs both emails confirmed and an approver who isn't in the set. Leaving a set is self-serve and immediate. Taking another account out needs an approved account in the set.
- **A link request answers the same way whatever the address.** The asker gets the same answer, the same note by email, the same records to read and the same wait (`linkAnswerMs`, default 2000 ms) whether or not the address has an account, whatever state it is in. Only an account that can be linked is invited, one open invitation per account from everyone (a unique key in the database holds this, even for requests that arrive together), and nothing joins a set until it confirms. Then the asker confirms from their own email. Open requests live in a `hat-requests` collection that no user can read and only the plugin can write, at most `maxLinked × 2` per account.
- **Hats.** Wearing a hat narrows the user before `req.user` exists, so every access rule follows it: admin, REST, GraphQL and the Local API with `req`. If narrowing fails, the request is signed out, never given full roles.
- **Step-up.** Switching into a sensitive hat asks for that account's second factor, remembered for 180 minutes (`stepUp.rememberMinutes`) per account, or per linked set (see below).
- **Step up on gain.** Pass `stepUpWhen` to decide for yourself when a switch asks for a code, in place of the `sensitive` flag. It gets the hat worn now (`from`) and the one it would become (`to`), each with the user as it would be worn, so a site can ask only when `to` holds a role or permission that `from` doesn't. Going down asks nothing, going up or sideways asks. Only an exact `false` skips the code. `true`, a throw or any other answer asks, so a broken check never lets a switch through.
- **One code for the whole set.** `stepUp.rememberPer: 'set'` remembers a good code for every account in the same linked set, for the same 3 hours, so one two-step covers the person. The default, `'account'`, is unchanged. An account in no set is remembered on its own either way. `stepUp.available` and `stepUp.verify` also get `signedIn` (the account that actually signed in) and `set` (the linked set's id, or `null`), so a site can check against one two-step for the person. `user` stays the account being switched into.
- **Hidden hats.** Set `hidden: true` on a hat in `hatsOf` and it isn't offered: it's left out of the switch, out of its Back to row, and out of `GET /hats`. A linked switch that names no hat goes to the account's narrowest hat only when that hat is offered, and is refused otherwise (`chooseHat`); it never moves up to a wider one. A switch into a hidden hat is refused through `POST /hats/switch` and `switchSession` alike, with the same `chooseHat` answer an unknown hat gets, before any code is asked for. Only a missing `hidden` or exactly `false` offers a hat: any other value, `'false'` or `null` included, hides it. See **What hidden doesn't do** below.
- **Revocation.** Unlinking, deleting a row, losing a role or deleting an account ends every session switched into or through it. Switched sessions also re-check their set on every request. An ended session's record is kept, marked revoked, so a session that Payload writes back by accident (two writes to an account's sessions at once) stays signed out. Old records are deleted once their Payload session is gone, at most 50 per switch. A switched session whose signed-in account no longer exists is refused and ended, even if the clean-up after that account's delete didn't finish. If the database fails during that clean-up, or while an unlink dissolves a set, the call answers with an error. A single delete or unlink with a transaction is then undone; in other cases the account can be deleted with some of its link rows left (see the limits under Upgrading).
- **Who may be linked.** Pass `canBeLinked` to say which accounts may be in a set at all, for example to keep young people's accounts out. It is asked for both accounts when a link is requested, again at each confirmation and at approval, by `linkTrusted`, and before a switch into another account. Leaving a set is never asked. With `disable.isDisabled`, an account your site has disabled can't be linked either. See **Linking from server code**.
- **Account controls.** `listLinkedAccounts`, `unlinkAccount`, `decouple`, `disableAccount` and `disableAll` let a site list a person's linked accounts, take one out, dissolve a set and disable accounts from its own server code, with the plugin's checks. `canControlAccounts` says who may do that to other people's accounts, and `disable` says what disabled means on your site. An optional `audit` hook runs before a change is committed, so a change that can't be recorded isn't made. See **Listing, unlinking, decoupling and disabling**.
- **Which account to sign in with.** `accountToSignIn` tells server code whether the person may sign in with a linked account, and which hat it would start in. It makes no session. See **Which account a person may sign in with**.
- **Link limits.** Pass `limit` to rate-limit link requests. Key it by the email address as well as the person, so many accounts can't each ask for the same address. It must answer exactly `true` to allow one. Any other answer, or a throw, refuses the request with `tooMany` (429) and nothing is sent.

Needs Payload sessions (`auth.useSessions`, on by default).

## On its own, and with others

**On its own:** it needs a users auth collection with Payload sessions, plus your `hatsOf` and `wear`, built from the roles you already have. Linking stays off until you set `canApproveLinks`, and switching into a sensitive hat is refused until you give it a `stepUp`.

**Needs:** Payload `^3.80.0` as a peer dependency, with React `^19.0.0` optional. No other EXTANT APE plugin is required.

**Only `true` counts.** `canApproveLinks`, `canControlAccounts`, `canBeLinked`, `stepUp.available`, `stepUp.verify` and `limit` must answer exactly `true` (or a promise of it). `disable.isDisabled` is read the other way round: only an exact `false` means the account is in use, and `true`, any other answer or a throw counts as disabled. Anything else is a no: `false`, `1`, `'yes'`, an object such as `{ valid: false }`, or an error thrown or rejected. A refused step-up answers 403 (`setUpTwoStep` or `wrongCode`), a refused approval 403 and a refused link request 429 (`tooMany`), never a 500. If your verifier returns a result object, pass its flag: `verify: async (a) => (await check(a)).valid === true`.

**Only `null` goes ahead.** `blocked(req, { action })` answers a reason or `null`. `action` says what is being asked for (`list`, `link`, `confirm`, `unlink`, `decouple`, `disable`, `switch` or `signIn`), so a hook can allow some and refuse others without reading the request's address. A hook that takes only `req` works as before. A non-empty string refuses switching, linking, unlinking, decoupling and disabling with 409 (`blocked`) and your reason. `null` or `undefined` goes ahead. Anything else, such as `''`, `false` or an object, and an error thrown or rejected, also refuses with 409 `blocked` and a general reason, never a 500.

**Works with:**
- **MFA:** MFA's `isOnFor` and `verify` make the `stepUp`. MFA's README has the two lines.
- **Masq:** your `blocked(req)` can refuse switching while masquerading, using Masq's `masqStateOf`. Masq's `canMasquerade` should refuse a switched session, using `hatsStateOf(user).via`.
- **Guardians:** Hats can be the switcher behind Guardians' required `actingFor`, so a guardian who switched into a kid's account is still seen as the guardian.
- **Audit Trail:** pass `onEvent` through Audit Trail's `fromPluginEvent`, and use `hatsStateOf(req)` in its `via`, so an entry says which account signed in and which hat was worn.

None of these are imported. The site connects them in its own config.

**Color Theory:** no direct link. The switcher uses its own `--hats-*` variables, which fall back to Payload's `--theme-*` colors, so it follows Color Theory's admin colors when its `applyToAdmin` option is on. The plain page it serves when your site has none of its own uses fixed colors and has no hook yet.

**Family:** It's part of the **Identity** family (a working draft): plugins designed to sit together for accounts and access.

## Use

```ts
import { hats } from '@extantape/payload-plugin-hats'

hats({
  hatsOf: (user) => [{ id: 'member', label: 'Member' }, { id: 'admin', label: 'Administrator', sensitive: true }],
  wear: (user, hat) => ({ ...user, roles: hat === 'admin' ? user.roles : ['member'] }),
  canApproveLinks: ({ user }) => user.roles.includes('admin'),
  stepUp: { available: (user) => hasAuthenticator(user), verify: ({ user, code }) => checkCode(user, code), rememberPer: 'set' }, // rememberPer is optional
  // optional: ask only when the new hat holds something the current one doesn't
  stepUpWhen: ({ from, to }) => holdsMoreThan(to.user, from.user),
  limit: ({ user, email }) => allowAttempt('hatsLink', `${user.id}:${email}`), // optional
  canBeLinked: ({ user }) => isAdult(user), // optional: who may be in a set at all
  disable: { isDisabled: (user) => user.status === 'disabled' }, // optional: your own status field
  blocked: (req, { action }) => (isViewingAsSomeoneElse(req) ? 'Stop viewing as someone else first.' : null), // optional
})
```

`wear` must return a narrowed copy of the user, never the user itself: Hats refuses the request if it gets the same object back, if a hat adds one the account doesn't hold, or if an ordinary hat keeps a sensitive one.

Endpoints, under the API route:

- `GET /hats` lists the acting account, its offered hats and its linked accounts. When the hat worn now is hidden, it also has `wearing: { id, label }`, so the switch can still say what the person is acting as.
- `POST /hats/switch { account?, hat, code? }` switches hat or account.
- `POST /hats/link { email }` asks to link another account. It answers 202 after `linkAnswerMs` whatever the address. Set `linkAnswerMs` above your slowest email send: work still running when it's up carries on after the answer, which a host that stops work after a response would cut short.
- `GET` and `POST /hats/confirm` handle the email confirmation.
- `POST /hats/unlink { account? }` takes an account out of the set.
- `GET /hats/accounts` lists the acting account's linked accounts, as `listLinkedAccounts` does. A controller adds `?of=<account id>`.
- `POST /hats/decouple { account? }` dissolves the whole set.

Approvers approve in the admin, under Accounts → Linked accounts.

The switch goes in the admin header (turn it off with `adminSwitch: false`). The plugin doesn't pass options such as `accountTitle` or `hatHelp` to the header switch, so a site that needs them sets `adminSwitch: false` and registers its own wrapper around `HatSwitcher`. For a site's own pages, `@extantape/payload-plugin-hats/client` has `HatSwitcher` for the header, `HatsSwitchedNote` for pages without a switch (mount it once in your layout, as `import { HatsSwitchedNote } from '@extantape/payload-plugin-hats/client'`, so a switch that lands on one of your own pages still shows its note), and `LinkedAccounts` for the account page. They need no Payload UI package.

**The switch.** A pill, "Acting as Author" (24 characters at most, never the email), opens a panel titled Switch role: a popover 360 px wide under the trigger, or a bottom sheet below 640 px (85% of the screen at most, scrolling inside, with a scrim and room for the phone's safe area). It shows the hat worn now, then one group per account, the current account first. Each group is a fieldset with a button per hat: safe hats first, then hats that ask for a code, tagged with a lock and Needs a code. The hat worn now is marked Current and does nothing. A safe hat switches in one tap (the hat worn is marked with `aria-current`, so a screen reader says which one it is). A hat that asks for a code opens a code screen, Confirm it's you, with Switch and Cancel; Cancel puts focus back on that hat. Escape on the code screen goes back to the list too, and keeps what was typed. Spaces and dashes in a pasted code are dropped. When the hat worn is above the narrowest one, a Back to Member row stays at the bottom. Escape, the close button and the scrim close it and return focus to the trigger; focus stays inside while it's open.

After a switch the page reloads (or your `onSwitched` runs) and a note says "Now acting as Curator. Switch back to Member." in a status region with a dismiss button. A note with a Switch back link stays until it's dismissed, and focus stays where it was. A note without one goes after 5 seconds (longer while hovered or focused), and focus moves to the new page's heading. It's kept in sessionStorage across the reload.

Site options on `HatSwitcher`, all optional:

- `accountTitle(account)`: each group's heading, for example its job ("Maintainer account"). Default: This account, Linked account. The email sits under it, small.
- `hatHelp`: a helper line under each hat, as `{ [hatId]: line }` or `(hat, account) => line`.
- `orderHats(hats)`: the order inside a group. Default: as `hatsOf` gives them, with hats that ask for a code last.
- `anotherWay`: text shown under Use another way on the code screen (recovery codes, say). Left out, the link isn't shown.
- `noteMs`: how long the note stays. Default 5000.

Colors and sizes come from `--hats-ink`, `--hats-paper`, `--hats-line`, `--hats-muted`, `--hats-hover`, `--hats-selected`, `--hats-error`, `--hats-focus` (an outline value), `--hats-row` and the rest in `src/client/styles.ts`. Unset, they follow the Payload admin's theme variables, so the switch matches the admin in light and dark, and then the surrounding text. There are no fixed colors.

Every word is replaceable for translation: pass `text` (see `defaultText`) to `HatSwitcher`, `HatsSwitchedNote` and `LinkedAccounts`. Each visible or spoken string has a key with an English default: the switch (`title`, `close`, `trigger`, `switchHint`, `actingNow`, `current`, `needsCode`, `switching`, `backTo`, `accountThis`, `accountLinked`), the code screen (`confirmTitle`, `confirmBody`, `codeField`, `confirmButton`, `cancel`, `anotherWay`, `enterCode`), the note (`nowActing`, `switchBack`, `dismiss`) and the account page (`linkedHeading`, `linkedIntro`, `thisAccount`, `status`, `unlinkAsk`, `unlink`, `unlinkNamed`, `keep`, `setFull`, `emailLabel`, `send`, `youUnlinked`, `unlinked`). Keys that are functions take the hat, account or number they speak about. `accountThis` and `accountLinked` are the default group headings; `accountTitle` still overrides them. Server answers carry a stable `reason` (for example `wrongCode`), and `text.reasons` gives your words for each; anything you leave out shows the English.

### What hidden doesn't do

`hidden` only takes a hat out of the switch and refuses switches into it. It isn't a permission boundary, and it doesn't take any role away:

- A plain sign-in still wears the account's full set of roles, the last hat, even when that hat is hidden. The person can switch down from it, but can't switch back up until they sign in again.
- A session already wearing a hat keeps it when the site hides that hat later, with the same roles. The switch names it as the hat acting now, gives it no row and no Back to, and lets the person switch away. They can't switch back to it.
- A session whose worn hat is gone falls to the narrowest hat, as before, even when that one is hidden, because a wider fallback would add roles.
- The default `showSwitch` counts only offered hats, plus a hidden hat worn now. A site's own `showSwitch` gets every hat, with its `hidden` flag.

To keep someone out of a role, take it out of `hatsOf` or out of their roles. Without `hidden` set anywhere, the plugin behaves exactly as before.

## Switching from your own route

`switchSession(req, { account, hat, code })` does what `POST /api/hats/switch` does, so a site can switch someone from its own route or screen without the picker. Both call the same function, so they answer the same and set the same cookie.

```ts
// app/api/enter-admin/route.ts (Next.js). Your own POST route, not the picker.
import { getPayload, type PayloadRequest } from 'payload'
import config from '@payload-config'
import { switchSession } from '@extantape/payload-plugin-hats'

export async function POST(request: Request) {
  const payload = await getPayload({ config })
  const { user } = await payload.auth({ headers: request.headers }) // the person's own sign-in cookie
  if (!user) return Response.json({ reason: 'signIn' }, { status: 401 })
  const { account, hat, code } = await request.json() // ids from your own screen; code only when it asked for one
  // The plugin reads method, Origin and Sec-Fetch-Site from this request and refuses a cross-site call.
  const req = { payload, user, headers: request.headers, method: request.method, url: request.url } as unknown as PayloadRequest
  const result = await switchSession(req, { account, hat, code })
  if (!result.ok) return Response.json({ reason: result.reason }, { status: result.status }) // needsCode, wrongCode, blocked, notLinked, locked ...
  return new Response(null, { status: 204, headers: result.cookie ? { 'Set-Cookie': result.cookie } : {} })
}
```

- It acts only for `req.user`. With nobody signed in it is refused (`signIn`, 401), and so is a switch into an account that is locked (`locked`, 403) or isn't email-verified when `auth.verify` is on (`unverified`, 403), as direct sign-in is. It has no option that skips a check: `blocked`, `notLinked`, `showSwitch` (`notAvailable`), the step-up checks, the session record and the old session's revoke all run, in the endpoint's order.
- It returns `{ ok: true, account, hat, cookie }` or `{ ok: false, status, reason, message }`. `cookie` is the `Set-Cookie` value for the new session, or `null` when the hat changed on the same account. The reasons are the endpoint's, `needsCode` included. It doesn't throw for a refusal, and an error from one of your hooks, or any other error inside the switch, is a refusal (`failed`, 500). A switch is never let through by a failing check.
- **Call it only from a same-origin POST, never from a GET.** A link on another site can send someone to a GET, and `SameSite=Lax` sends the sign-in cookie on that top-level request, so a GET that switches would move them into a stronger account whenever a code is still remembered. Opening `/admin` may show an Enter admin screen with a button, and the code field when one is needed. The button posts. Nothing switches on the page load. `switchSession` checks this itself, and fails closed: it refuses (`notPost`, 405) unless `req.method` is POST, and refuses (`crossSite`, 403) when an `Origin` header is present and isn't this site's own origin (the request's URL or Payload's `serverURL`), or when `Sec-Fetch-Site` is present and isn't `same-origin`. The request you pass must carry the method, headers and URL, as in the sample. Also set `csrf` in your Payload config to your site's origins, so Payload's own cookie sign-in checks the same list.
- Going back down to the account the person signed in with needs no new sign-in: the session's `via` keeps that account. With a gain-based `stepUpWhen` going down asks for no code. That holds while the link is approved and `blocked()` allows it. Unlinking, losing the role or deleting the account ends switched sessions, and the person signs in again. `onEvent`'s `switched` carries `via`, so admin work stays recorded against the staff account.
- For one code per sitting across a person's accounts, use a gain-based `stepUpWhen` with `stepUp.rememberPer: 'set'`, and don't set `sensitive` on those hats. One code covers the whole set for `stepUp.rememberMinutes` (default 180), then it asks again. The plugin offers no "first entry ever": the expiry is what makes step-up worth having.

## Linking from server code

Three functions for a site's own server code, beside the endpoints. `requestLink` acts only for `req.user`. None has an option that skips a check.

- `requestLink(req, { email })` is `POST /hats/link` as a function, for a site's own route. It returns `{ ok: true, reason: 'linkSent', message }` or `{ ok: false, status, reason, message }`, and doesn't throw for a refusal. `ok: true` means the request was taken, whatever the address, so a route should answer 202 with the same words every time.
- `linkTrusted(payload, { accounts, by, req? })` links accounts your site has already vetted, such as an account it made for someone or an invitation it sent and saw accepted. The accounts are approved at once. It skips the confirmation emails and the approver on purpose, and it skips nothing else: it runs the same check as a link request, a confirmation and an approval. `accounts` is two or more exact account ids. `by` is the account that vetted them, or `null` when the site itself did; it is recorded on the rows and in the `linked-trusted` event. Accounts already together in a set keep that set and the others join it, and rows still waiting there become approved. It returns `{ ok: true, set, accounts }`. A refusal is thrown as a `HatsRefusal`, an `Error` with a stable `reason` and a `status`; its message is written for logs. With a transaction (pass your `req` to join yours) a refused or failed call is rolled back. Without one, the rows the call made are taken back.
- `getLinkedSet(payload, accountId, { req? })` is a read-only look at an account's set: `{ link, rows: [{ account, status }], members, approved }`, all empty for an account in no set or an id that isn't exact. It checks nobody's access.

**`linkTrusted` and `getLinkedSet` are for server code only.** The plugin adds no endpoint for either, and Payload serves only collections and registered endpoints over REST and GraphQL, so nothing outside your server can call them. If you wrap one in a route of your own, that route's access is yours to get right. The collections stay closed as before: `hat-links` refuses create, update and delete from any user, and `hat-members` refuses a create from anything but the plugin, server code with `overrideAccess` included.

**One check for every way of linking.** A link request, the invited account's confirmation, the asker's own confirmation, an approval and `linkTrusted` all call one function, so they can't drift apart. In order it refuses: the same account twice (`sameAccount`), an account that is already in another set or would be in two (`alreadyLinked`), an account `disable.isDisabled` doesn't call in use (`disabled`), an account `canBeLinked` doesn't allow (`notLinkable`), and a set that would pass `maxLinked` (`setFull`). After a write that adds rows, the set is read again, and a call that finds it over `maxLinked` takes its own rows back. Two links that both pass the check a moment apart can therefore both be refused, and the set never ends up over the limit.

## Listing, unlinking, decoupling and disabling

Five more functions for a site's own server code. Each acts only for `req.user`, asks `blocked` first, has no option that skips a check, and returns `{ ok: true, ... }` or `{ ok: false, status, reason, message }`. None throws for a refusal, and an error from one of your hooks is a refusal too. Account ids must be written exactly as your users collection writes them.

- `listLinkedAccounts(req, { of? })` returns `{ ok, set, accounts: [{ id, label, you, status? }], maxLinked }`. A person sees themselves and the approved accounts. An account still waiting stays hidden, so a link request never shows whether an address has an account. With `of`, a controller reads another account's set: every row with its `status`, and an email in `label` only for approved accounts (the id otherwise). `GET /hats/accounts` is the same call, with `?of=` for a controller.
- `unlinkAccount(req, { account? })` takes one account out and returns `{ ok, account, signedOut }`. `POST /hats/unlink` is the same call.
- `decouple(req, { account? })` dissolves the whole set the account is in (yours by default) and returns `{ ok, unlinked, signedOut }`. Every account stays whole, and every session switched through the set ends. `POST /hats/decouple` is the same call. A person gets back the accounts they could see; a controller gets every account.
- `disableAccount(req, { account, decouple?, reason?, dryRun? })` disables one account through your `disable.apply`.
- `disableAll(req, { account, decouple?, reason?, dryRun? })` disables every approved account in that account's set. Both return `{ ok, disabled, skipped, unlinked }`, where `skipped` holds the accounts that were disabled already. With `decouple: true`, `disableAccount` also takes that account out of its set and `disableAll` dissolves the set. `dryRun: true` runs every refusal and writes nothing, so it works as a preview.

**Disable has no endpoint.** Call `disableAccount` and `disableAll` from your own admin route, behind your own screens and confirmation.

**Two options turn this on.** `canControlAccounts({ req, user })` says who may list another account's set, take an account out of any set, dissolve a set and disable accounts. It is separate from `canApproveLinks`, and nobody is a controller until you set it. `disable` says what disabled means on your site, because the plugin keeps no status of its own:

```ts
hats({
  canControlAccounts: ({ user }) => user.roles.includes('owner'),
  disable: {
    apply: ({ req, account, reason }) => req.payload.update({ collection: 'users', id: account.id, data: { status: 'disabled' }, req }),
    isDisabled: (user) => user.status === 'disabled',
    protect: ({ account }) => account.roles.includes('owner'), // optional
  },
  audit: ({ req, ...entry }) => req.payload.create({ collection: 'audit-log', data: entry, req }), // optional
})
```

Write with the `req` you are given in `apply` and `audit`, so your writes join the plugin's transaction.

**What a disable does, in order.** Every check runs before anything is written. Then `apply` is called once for each account that isn't disabled yet. Then every session the plugin keeps a record for on those accounts ends: the ones switched into them, switched through them, or wearing a hat. Then, with `decouple`, the rows go. Then `audit` gets its entries, and only then is the change committed. A plain sign-in that never switched has no record with the plugin, so ending it is your `apply`'s job. An account approved into the set while a `disableAll` runs is disabled in the same call; if it can't be (a protected one, say) the call answers with that refusal.

**Audit.** `audit({ action, actor, account, via, hat, reason, req })` is called once for each account a trusted link, an unlink, a decouple or a disable touches. `action` is `linked-trusted`, `unlinked`, `decoupled` or `disabled`; an account that is both disabled and taken out gets one entry for each. It is awaited before the change is committed. If it throws, the call is refused with `auditFailed` (500). With transactions the change is undone. `linkTrusted` takes its rows back in either case. On a database without transactions an unlink, a decouple or a disable that was already written stays, and its entry is missing: running the call again finishes the job, but an account that is by then unlinked or disabled is skipped and gets no entry, so log the `auditFailed` answer yourself there. `onEvent` is separate and unchanged: best effort, after the change.

**A repeat finishes the job.** An account that is already disabled is skipped, and an account already out answers `notInSet`. So a run that stopped halfway, because `apply` failed on the second account for example, can be run again.

**The step-up challenge.** `stepUp.available` and `stepUp.verify` also get `hat`, the hat being switched into. `stepUp.challenge({ req, user, hat, signedIn, set })` is optional: the plugin calls it at the one moment a switch is about to answer `needsCode` and no code came with the request, so a site that sends its code by email sends it exactly then. It isn't called when the hat is already worn, when a code is remembered, or when a code was given. If it throws, the switch is refused (`failed`, 500).

## Which account a person may sign in with

`accountToSignIn(payload, accountId, { req, defaultHat? })` answers one question for server code: may the person behind `req` sign in with this linked account, and which hat would it start in. It is a read. It writes nothing and makes no session, cookie or token, on a yes or on a no.

```ts
const result = await accountToSignIn(payload, accountId, { req, defaultHat: storedDefaultFor(accountId) })
// { ok: true, account, hat, via, needsStepUp } or { ok: false, reason }
```

- **Who is asking.** The caller is `req.user`, so pass the person's own signed-in request. Without it the answer is `signIn`. `via` is the account they signed in with, which differs from the account they are acting as after a switch.
- **Which accounts.** Only an account with an approved row in the same set as the account the caller is acting as. Both rows are read from the database on every call, so an answer never outlives an unlink. The caller's own account is refused (`sameAccount`). An account in another set, one still waiting, one that doesn't exist and an id that isn't exact all answer `notLinked`.
- **Masquerading.** `blocked` is asked first, with the action `signIn`. A hook that refuses while someone is viewing as another person refuses this too (`blocked`).
- **The same checks as linking and login.** The shared link check runs on the caller and the target, so a disabled account (`disabled`), one `canBeLinked` rules out (`notLinkable`) and a set over `maxLinked` (`setFull`) are refused. An account Payload's own login would turn away is refused too (`locked`, `unverified`), by the same code the switch uses.
- **The hat is the target account's own.** The plugin stores no default hat, so pass yours as `defaultHat`. It is used when the account holds it and it is offered. A default the account no longer holds, one it never held and a hidden one all fall to the account's narrowest hat, as does no default at all. The hat worn on the caller's account plays no part, so nothing is gained by asking from a wider hat. An account with no hats answers `hat: null`. An account whose narrowest hat is hidden is refused (`chooseHat`), as a switch that names no hat is.
- **A sensitive hat still needs its code.** When the hat would ask for a code in a switch, the answer is `ok: true` with `needsStepUp: true`. It uses the switch's own rule, `stepUpWhen` and a remembered code included, so the two agree. The helper sends no code and calls no `stepUp` hook. The only way to a session is `switchSession` or `POST /hats/switch`, which run every check again and ask for the code, so the step can't be skipped.
- **It doesn't throw for a refusal.** An error from one of your hooks is a refusal too (`failed`).
- **`onEvent`** gets `{ type: 'sign-in-account', req, from, account, hat, via, needsStepUp }` for each yes. Best effort, like the other events.

**The reason is for server code only.** The plugin adds no endpoint for this. If you put a route on top, send `signInAnswer(result)` and nothing else: it gives every refusal the same status and body (403, `notAvailable`), whatever the reason, and leaves `via` out of a yes. A route that passed the reason on would tell a caller who is linked to whom.

```ts
const { status, body } = signInAnswer(await accountToSignIn(payload, accountId, { req }))
return Response.json(body, { status })
```

## What is refused

Every row fails closed. A hook that throws, or answers anything but the exact value, counts as a no.

| Action | Allowed | Refused with |
| --- | --- | --- |
| Any call | A signed-in account of the users collection, in a Hats session | `signIn` 401 |
| Any write | Only when `blocked` answers null | `blocked` 409 (covers masquerade and read-only sessions) |
| `listLinkedAccounts` for yourself | Always, including read-only sessions | none |
| `listLinkedAccounts` for `of` | Controller only | `notAllowed` 403 |
| `requestLink` | Both accounts pass `canBeLinked`, `canApproveLinks` is set, `limit` allows | `linkingOff` 403, `tooMany` 429, `setFull` 400. A non-linkable invitee answers 202 like any unknown address, so nothing leaks. |
| `linkTrusted` | Server code. Plugin still enforces: different accounts, neither in another set, size limit, `canBeLinked` on both, no disabled account | `setFull`, `alreadyLinked`, `notLinkable`, `disabled` (thrown to server code, not shown to people) |
| `unlinkAccount` yourself | Always, even for a minor or a disabled account | `notInSet` 404 if not in a set |
| `unlinkAccount` another | An approved member of the same set, or any member while nobody in the set is approved yet, or a controller | `notAllowed` 403. An unconfirmed account answers `notInSet`, as today. |
| `decouple` | An approved member of that set, or a controller | `notAllowed` 403, `notInSet` 404 |
| `disableAccount`, `disableAll` | `canControlAccounts` answers exactly true | `notAllowed` 403 |
| Disable the acting account, or the account the session signed in with | Never | `cannotDisableSelf` 403 |
| Disable a protected account | Never through this API | `protectedAccount` 403 |
| Disable, set includes an unapproved invitee | Invitee is never touched | (skipped, not an error) |
| Any switch into a disabled account | Never | `disabled` 403 (new, from `isDisabled`) |
| Switch into an account `canBeLinked` refuses | Never | `notAvailable` 403 |
| Host hook (audit, apply, blocked) throws | Never goes ahead | `auditFailed` 500, `failed` 500, `blocked` 409 |
| `accountToSignIn` without the caller's own signed-in request | Never | `signIn` |
| `accountToSignIn` for an account that isn't approved in the caller's set | Never. An account in another set, one still waiting and no account answer the same | `notLinked` |
| `accountToSignIn` for the caller's own account | Never | `sameAccount` |
| `accountToSignIn` while `blocked` says no, as while masquerading | Never | `blocked` |
| `accountToSignIn` after an unlink | Never: the link is read on every call | `notLinked` |
| `accountToSignIn`, the hat | The target account's own default. One it no longer holds falls to its narrowest hat | `chooseHat` when that hat is hidden |
| `accountToSignIn`, a sensitive hat | Answered `needsStepUp: true`, with no session | (the switch asks for the code: `needsCode` 401) |
| `accountToSignIn` for a disabled, ruled-out or locked account | Never | `disabled`, `notLinkable`, `locked`, `unverified`, `setFull` |
| `accountToSignIn`, a host hook throws | Never goes ahead | `notLinkable`, `blocked`, `failed` |
| A route's answer for `accountToSignIn` | `signInAnswer` gives every refusal the same answer | `notAvailable` 403 |

What the table leaves to the rows around it:

- **Any call** covers every function above and `requestLink`. A switch from a sign-in with no session record (an API key, say) still answers `signIn` with 400, as it did.
- **Any write** covers a link request, a confirmation, an unlink, a decouple, a disable (a dry run included) and a switch. `blocked(req, { action })` is told which: `link`, `confirm`, `unlink`, `decouple`, `disable` or `switch`. A controller's listing of another account's set asks it too, with `list`, so a session you block can't read other people's sets. Listing your own set never asks. A blocked confirmation shows a page with your reason and status 409, and leaves the link unused, so it works once you allow it.
- **`listLinkedAccounts` for `of`** answers `notFound` (404) to a controller for an id that is no account.
- **`requestLink`** also refuses an asker `canBeLinked` doesn't allow (`notLinkable`, 403) and a disabled asker (`disabled`, 403). Both depend only on the asker, so they say nothing about the address.
- **`linkTrusted`** also throws `sameAccount` (400), `tooFew` for fewer than two accounts (400), `unknownAccount` for an id that isn't exact or isn't an account, `by` included (404), `auditFailed` (500), and `failed` (500) when a write didn't go through after three tries. `setFull` is 400, `alreadyLinked` 409, `notLinkable` and `disabled` 403.
- **`unlinkAccount` another** and **`decouple`**: an account outside your set, one still waiting to confirm, and an id that isn't exact all answer `notInSet`, the same as an account that doesn't exist. A controller can take out a waiting account, and gets `notInSet` only when the account is in no set.
- **`disableAccount`, `disableAll`** answer `disableOff` (403) to a controller when `disable.apply` isn't set, and `notFound` (404) for an id that is no account. `disableAll` on an account that isn't approved in a set disables that one account, since a link nobody approved isn't a link yet.
- **Protected accounts.** `disable.protect` is read the careful way round: only an exact `false` leaves an account open to a disable. `true`, any other answer and a throw protect it, and one protected account among several refuses the whole call. Without `protect` no account is protected.
- **Any switch into a disabled account** covers a hat change on a disabled account as well. The account is read again after the new session is made, so a switch and a disable at the same moment leave no session behind.
- **`accountToSignIn`** refusals carry a reason and nothing else: no status and no message, since they aren't for a browser. `signInAnswer` is what a route sends.
- **Host hooks.** A throw from `canBeLinked` is `notLinkable`, from `isDisabled` is `disabled`, from `canControlAccounts` is `notAllowed`, from `protect` is `protectedAccount`, and from `stepUp.challenge` is `failed`.

## Upgrading from 0.6.1 (unreleased)

No new collections or fields, so there is no migration and no types to regenerate. What a host can notice:

1. `blocked` gets a second argument, `{ action }`. A hook that takes only `req` is unaffected.
2. `blocked` is now asked before a confirmation too, with `action: 'confirm'`. The confirming request often has nobody signed in, so a hook that reads `req.user` must cope with that. A hook that throws there refuses the confirmation.
3. `POST /hats/link` and `POST /hats/unlink` answer `signIn` with 401 for a sign-in that has no session record. It was 400.
4. A confirmation into a set that filled up at the same moment is refused and its rows are taken back. Two confirmations that race for one seat can both be refused; asking again works.
5. With `canBeLinked` or `disable.isDisabled` set, link requests, confirmations, approvals and switches are refused for the accounts they rule out. Without them nothing changes.
6. New `onEvent` types `linked-trusted`, `decoupled` and `accounts-disabled`. A handler that ignores unknown types keeps working.
7. **Unlinking another account is tighter.** It needs an approved account in the same set, or any account in the set while nobody in it is approved yet, or a controller. Before, any account in a set could take another out, so an account still waiting could remove an approved one. Such a call now answers `notAllowed` (403). Leaving a set yourself is unchanged.
8. A switch into an account `disable.isDisabled` calls disabled is refused (`disabled`, 403). Only if `disable.isDisabled` is set.
9. `POST /hats/unlink` answers `{ ok, account, signedOut }`; `account` is new. It runs in a transaction where the database has them, and with transactions two unlinks of one account at the same moment give one `notInSet`.
10. `stepUp.available` and `stepUp.verify` get `hat` as well. Nothing to change in a hook that ignores it.
11. Two new endpoints, `GET /hats/accounts` and `POST /hats/decouple`. Both act only for the signed-in account and ask `blocked` as described above.
12. `blocked` can be asked with a new action, `signIn`, and `onEvent` has a new type, `sign-in-account`. Both happen only when your own code calls `accountToSignIn`.

## Upgrading from 0.4.0

Sets already approved keep working, and requests still pending from 0.4.0 complete through their old links with the same confirmations and approval.

**On MongoDB there is no database step.** The plugin's 0.4.0 collections keep exactly the indexes 0.4.0 built, so a site with `ensureIndexes: true` starts on a 0.4.0 database as it is. Payload builds the new `hat-requests` collection's indexes when it starts. If you've turned Mongoose's `autoIndex` off, build those yourself before link requests are made, including the unique one on `holds`.

**On Postgres or SQLite**, run `payload migrate:create`, then `payload migrate`. The migration adds the `hat_requests` table, with its unique `holds` column, and makes `hat_link_members.user_id` and `hat_requests.requested_by_id` nullable so the database's foreign key can clear them while an account is deleted (the plugin removes those rows straight after and still requires both on every write). Schema push mode (`push: true`, the development default) can't move a 0.4.0 SQLite schema: it stops on the existing `hat_members_link_idx` index, so use a migration there too. In 0.4.0 on SQL databases linking didn't work (ids were written as strings) and deleting a linked account failed; both work now.

Everything else that changes for a host, in full:

1. Regenerate types with `payload generate:types` (new `hat-requests` collection, new export `REQUESTS`).
2. Review a custom `reasons.linkSent` text: it shouldn't name the address.
3. Link requests answer 202 after `linkAnswerMs` (new option, 2000 ms by default). A value outside 0 to 2147483647, or one that isn't a number, stops startup.
4. In an `onEvent` handler, use `by` for the asker on `link-requested`. It fires at ask time only when the asker is already in a set. Otherwise it fires as the other account confirms, just before `link-confirmed`, on that request: `req.user` there may be nobody, or the invited person, who may be a child.
5. A handler that throws on `link-requested`, `link-confirmed`, `unlinked` or `sessions-revoked` is logged by a short error name and skipped, and what it reported still happened. The plugin waits at most 2 seconds for each of those handlers.
6. Key `limit` by address as well as person.
7. Startup refuses a config that already has a `hat-requests` collection.
8. A `hatsInternal` or `hatsDissolving` key in `context` means nothing.
9. `confirmURL`, `sendEmail` and `onEvent` run without the plugin's mark, and so do your own hooks and other plugins' hooks, on any collection and field. Their writes are checked like any other server write, so they can't write `hat-requests`.
10. If your users collection has afterDelete hooks, the plugin's now runs first, and only for a delete that happened.
11. `POST /hats/unlink` and `POST /hats/switch` take only an exact account id. Anything else, including the text `null`, is refused (`notInSet` on unlink, `notLinked` on switch) before any database query.
12. A database failure during the plugin's clean-up after an account delete, during an unlink, or during an approver's delete of a member row now fails that call. For a single delete with a transaction the whole change is undone; for a bulk delete, or without a transaction, see the limits below.

Limits to know about: with `autoIndex` off and no `holds` index, requests arriving together can each send an invitation. Don't call the link endpoint's handler inside a transaction your own code opened: a refused claim ends it. Anyone signed in can hold an account's one open invitation until it expires (`confirmHours`), which delays other invitations to that account. Without transactions, a database failure part way through an account's clean-up leaves the account deleted and some of its rows behind; sessions through it are still refused. In a bulk delete on MongoDB with transactions, one account's failed clean-up ends Payload's shared transaction: the error is reported, but that account itself is still deleted, with its member row, set, requests and session record left behind (sessions through it stay refused), and the other accounts in the call can be deleted too. Delete linked accounts one at a time.

The changelog lists every change.

## Commands

```bash
npm test          # Vitest, in-memory MongoDB
npm run typecheck
npm run build
```

## License

MIT. See `LICENSE`.
