# Test audit

Newest first.

## 2026-12-14: LinkedAccounts headingLevel (PR 26)

- **Promise:** `headingLevel` takes `h2` (default), `h3` or `none`; any other value falls back to `h2`, and only the two known tags are ever rendered. `none` drops the heading and the intro paragraph takes focus.
- **Covered** (`test/a11y.test.tsx`, 4 tests): the default h2, h3, none (no heading, no accessible name on the section, intro focus), and the fallback for `h5`. The h3 and none tests fail on the old component; the fallback test fails on a version that passes the prop through as the tag.
- **Added in review:** a probe of 24 values (undefined, `H3`, `'none '`, `script`, markup, null, numbers, objects) gave exactly one heading each, and never a script, iframe or img tag.
- **Gaps skipped:** a screen reader or browser check. `headingClassName` is ignored with `none`; the README does not say so yet.

## 2026-12-13: adminSwitch text for the header switch (K1017)

- **Covered, added** (`test/admin-switch.test.ts`): default and `true` register the plain path; `false` registers nothing; text is passed as client props; functions and non-text values never reach the config; the switch headings follow `accountTitles`, fall back to the defaults, and `accountTitle` wins.
- **Skipped:** the rendered header switch in a browser (the existing switcher tests cover the panel itself).

## 2026-12-07: the way home, transactions handed back, blocked and limit at startup (PR 21)

- New promises: a switched session whose first signer `canBeLinked` rules out gets a menu with only `home`, and the note's one button switches there; no `home` when that switch would ask for a code; `req.transactionID` comes back as it came from the linking and account functions; a `blocked` or `limit` that isn't a function refuses to start.
- Covered: `test/linking.test.ts`, each with and without transactions: the menu before and after the flag, the switch home, `stepUpWhen` answering `true`, `null`, `0`, `''`, `'no'` or nothing (no `home`, 403, nothing changes) and `false` (`home` back); the req tests for `linkTrusted`, `linkAccounts` and `unlinkAccount` after a success, a refusal and a throw. `test/startup-linking.test.ts`: nine bad values each for `blocked` and `limit`. `test/switcher.test.tsx`: `SwitchedNoteBanner` with and without `home`, translated words, the error. `test/a11y.test.tsx` (jsdom): the click sends `{ account, hat }`, a refusal shows the server's words, the note outlasts `noteMs` and keeps focus.
- Gap found in review and closed: the menu offered `home` when the switch home would ask for a code, and the click could only fail. The step-up case fails without the fix.
- Gaps skipped: the button in a real browser or with a screen reader; SQL adapters. Noted for later, outside this PR: `stepUpWhen` isn't type-checked at startup, and a timing test in `test/hats.test.ts` near line 1448 can fail on a loaded machine.

## 2026-12-06: server paths and the switch meet the shared check; startup fails closed

- New promises: `linkAccounts`, `approveLink` and a repeat approval run the shared check; a switch is refused when the signed-in account or the target is a minor or disabled; a mistyped `canBeLinked` or `disable` refuses to start.
- Gap found by the security review and closed: those server paths and the switch skipped `canBeLinked` and `disable.isDisabled`. Added 28 cases in `test/linking.test.ts` ("server code and the switch meet the same check"), each run with and without transactions: minor or disabled accounts joining a new or existing set, the five answers that aren't an exact `true`, an account that became a minor or disabled after confirming, and both sides of a switch. Four cases in `test/startup-linking.test.ts` for the startup check.
- Suite before this entry: 225 before the 2026-12-02 work, 319 after it. Full suite now: 630 passed, after merging main and the later review rounds.
- Also closed from the delta review: a person who first signed in and was disabled or marked a minor afterwards could still switch between linked accounts. One case in `test/linking.test.ts`, which fails without the fix.
- Closed after the review of the merged PR 17 head: `accountToSignIn` now checks the person who first signed in, like the switch (one case in `test/signin.test.ts`, fails without the fix); a mistyped `audit`, `disable.apply`, `disable.protect` or `stepUp.challenge` refuses to start (one case in `test/startup-linking.test.ts`); two decouples of one set at once no longer answer 500 when the loser's write collides, because the retry now recognizes the plugin's own collision error. The existing race test caught that one. The switch test now expects `disabled` when the target is disabled and `notAvailable` for the other cases.
- Closed after the second and third reviews of the PR 17 head: a switched session follows the person who first signed in. A disabled first signer ends it on the next request. A minor first signer can't change hats, switch onward, link, unlink, list, decouple, approve (`approveLink`, `linkAccounts` with `approve`, the admin form), or read and delete rows through the collections, and `accountToSignIn` refuses; going back to their own account is allowed (three cases in `test/linking.test.ts`, the third checks all three approval paths and fails without the fix, and the older first-signer cases in `test/linking.test.ts` and `test/signin.test.ts` now expect the ended session for a disabled one). Still open: the built-in switch note has no way home for a minor first signer (the API has one). The host's own routes keep working in a minor first signer's switched session, because the plugin doesn't see them. `blocked` and `limit` set to a false value still switch their checks off without a startup error; skipped as low. A throw or a non-false answer from `disable.isDisabled` ends a switched session for good, which fails closed.
- Gaps skipped: SQL adapters, a host's own transaction through `req`.

## 2026-12-02: accountToSignIn

Suite: 427 tests before, 446 after.

- New promises: the helper answers only for an approved account in the caller's set, read on every call; it is refused for the caller's own account, without the caller's request and while `blocked` says no; the hat is the target's own and never the caller's; a sensitive hat answers `needsStepUp` with no session; it writes nothing and issues nothing; a refusal carries a reason only, and `signInAnswer` gives a route one answer for all of them; the plugin adds no endpoint for it.
- Always covered (access, refusals, fail closed), all in `test/signin.test.ts`. Each new table row has a test named "row:" that checks the result is exactly `{ ok: false, reason }`, and an unchanged snapshot of sets, rows, requests, session records, accounts and Payload sessions, with no event and no code challenge:
  - No caller: "row: without the caller’s own signed-in request it is refused (signIn)", six kinds of call.
  - Not approved: "row: an account whose row, or the caller’s own, is not approved is refused (notLinked)".
  - Another set: "row: an account in another set, in no set, or that is no account is refused the same way (notLinked)", nine ids that aren't exact.
  - Own account: "row: the caller’s own account is refused (sameAccount)", in a switched session too.
  - Masquerade: "row: while blocked says no, as a host does while masquerading, it is refused (blocked)", four answers, and the action name.
  - Stale read: "row: the link is read on every call, so an answer never outlives an unlink (notLinked)", on one request object, after an unlink and after a row deleted straight from the database.
  - Removed hat: "row: the hat is the target account’s own default, and a default it no longer holds falls to the narrowest", three tests, with the caller wearing a wider and a different hat.
  - Step-up: "row: a sensitive default hat answers needsStepUp with no session, and only the switch, with its code, makes one".
  - Other accounts: "row: an account the shared link check or Payload’s own login turns away is refused (disabled, notLinkable, locked)".
  - Hooks: "row: a host hook that throws is a refusal, never a throw".
  - A route's answer: "row: signInAnswer gives a browser the one same answer for every refusal".
- Covered, behavior: the yes answer and its `sign-in-account` event with `via` and `hat`; `via` from a switched session; "opens no door".
- Changed tests: none. The switch's locked and unverified tests in `test/hats.test.ts` now run through the shared `loginBar` and pass as they were.
- Gaps skipped: `unverified` and `setFull` through the helper (`unverified` is one function shared with the switch, which tests it; `setFull` needs a set already over `maxLinked`, which the shared check's own tests cover); `stepUpWhen` with the helper (it calls the switch's `needsStepUp`, tested there); MongoDB without transactions and SQL (the helper only reads); response timing, which isn't made equal and the README doesn't promise.

## 2026-12-02: listing, unlinking, decoupling, disabling, audit and the step-up challenge

Suite: 319 tests before, 427 after.

- New promises: the refusal table in the README, row for row; unlinking another account needs an approved account, an unapproved set or a controller; a decouple ends every session through the set and leaves the accounts whole; a disable never touches the caller, a protected account or an unapproved invitee; `audit` runs before the commit and a throw refuses; a switch into a disabled account is refused and leaves no session; `stepUp.challenge` fires only when a code is needed and absent; the collections stay closed and disable has no endpoint.
- Always covered (access, refusals, fail closed), all in `test/accounts.test.ts`, on MongoDB with and without transactions. Each new table row has a test named "row:" that checks status, reason and an unchanged snapshot of sets, rows, requests, session records and accounts:
  - Any call: "row: any call without a signed-in account in a Hats session is refused (signIn 401)", five functions, three kinds of request.
  - Any write: "row: any write goes ahead only when blocked answers null (blocked 409)", four answers, plus the action names.
  - Own listing: "row: listLinkedAccounts for yourself is always open, in a blocked session too".
  - Listing for `of`: "row: listLinkedAccounts for another account is for a controller only (notAllowed 403)", five not-true answers and the option absent.
  - Own unlink: "row: unlinkAccount yourself always works, for an account canBeLinked refuses and a disabled one too".
  - Unlink another: "row: unlinkAccount another (notAllowed 403; an unconfirmed account answers notInSet)", nine ids that aren't exact.
  - Decouple: "row: decouple (notAllowed 403, notInSet 404)".
  - Disable: "row: disableAccount and disableAll need canControlAccounts to answer exactly true (notAllowed 403)".
  - Self: "row: disabling the acting account, or the account the session signed in with, is refused (cannotDisableSelf 403)".
  - Protected: "row: disabling a protected account is refused (protectedAccount 403)", four answers that aren't `false`.
  - Invitee: "row: an unapproved invitee in the set is never touched by a disable".
  - Disabled switch: "row: any switch into a disabled account is refused (disabled 403), with and without a remembered code".
  - Hooks: "row: a host hook that throws never goes ahead (audit auditFailed 500, apply failed 500, blocked 409)".
  - The `requestLink`, `linkTrusted` and `notAvailable` rows keep their tests in `test/linking.test.ts`.
- Covered, behavior: disable calls `apply` once per account, ends sessions and skips disabled accounts; `decouple` on both disables; `dryRun`; `disableOff`; the challenge with a code absent, wrong, good, remembered per account and per set; `verify` gets `hat`; audit entries for each action; "the new functions open no door".
- Covered, races with a real overlap: "at the same moment" (a confirmation against a decouple with writes held until both read, then a plain overlap; two unlinks and two decouples five times each; a disable between a switch's checks and its session record; an account approved into a set during `disableAll`); `apply` failing on the second account, then a rerun.
- Changed tests: none of the 319 earlier tests needed a new expectation for the unlink rule; the endpoint list in `test/linking.test.ts` gained the two new endpoints.
- Gaps skipped: SQL adapters and a host transaction on `req` (as in the entry below); an unlink racing an approval, and a `disableAll` racing an approver in the admin (the trusted-link version of that race is covered, and both go through the same row write); the admin account page's Unlink button against the tighter rule in a browser (the endpoint's answer is covered, and the page shows the server's reason).

## 2026-12-02: the shared link check, linkTrusted, canBeLinked, blocked's action

Suite: 225 tests before, 319 after.

- New promises: one check behind the request, both confirmations, the approval and `linkTrusted`; `linkTrusted` is server-only and leaves nothing changed when it refuses; `canBeLinked` and `disable.isDisabled` fail closed; `blocked` is told the action and is asked before a confirmation; a set never passes `maxLinked`, also when links arrive together; the collections stay closed to outside writes.
- Always covered (access, refusals, fail closed), all in `test/linking.test.ts`, on MongoDB with and without transactions. Each README table row has a test named "row:" that checks status, reason and an unchanged snapshot of sets, rows, requests, session records and accounts:
  - Any call: "row: any call without a signed-in account in a Hats session is refused (signIn 401)".
  - Any write: "row: any write goes ahead only when blocked answers null (blocked 409)", four answers, across request, unlink, confirmation and switch, plus the action names and a one-argument hook.
  - `requestLink`: "row: requestLink" (`linkingOff`, `tooMany`, `setFull`, the asker's `notLinkable` and `disabled`, an invitee answered like an unknown address with the same mail and records, five not-true answers).
  - `linkTrusted`: "row: linkTrusted" (nine refusals, bad input, five not-true `canBeLinked` answers, four not-false `isDisabled` answers, no endpoint, collection creates, updates and deletes still refused).
  - Switch: "row: a switch into an account canBeLinked refuses is refused (notAvailable 403)".
  - Hooks that throw: "row: a host hook that throws never lets a link through".
- Covered, behavior: "the same refusal through every way of linking" (a ruled-out account, a disabled account and a full set through each path); a trusted link writes approved rows, joins a shared set and approves waiting rows; `getLinkedSet`.
- Covered, races with a real overlap: two trusted links and two confirmations into the last seat, with every write held until both callers finished their checks; three parallel trusted links into one seat, five rounds; one account in two trusted links at once.
- Gaps skipped: SQL adapters (the new code uses Payload's Local API and one `db.updateOne`, as existing code does; the main suite's SQLite run by hand wasn't repeated); a host transaction passed in on `req` (the code path is the same as no transaction started here, with the manual take-back); Postgres row locking under the set touch.

## 2026-12-03: a code remembered per hat

- New promises: with `stepUp.rememberPer: 'hat'` a good code covers that account and that hat only; it still expires after `rememberMinutes`; an entry stored under `'account'` or `'set'` covers no hat; a read with no hat id is not remembered; `'account'` (the default) and `'set'` behave as before; a `rememberPer` outside the three values refuses to start.
- Covered: `test/remember-hat.test.ts` (10 cases, in-memory MongoDB). Each refusal checks the status, the reason and that the session record, the account and the worn hat are unchanged: another hat on the same account through `switchSession` and the endpoint, a wrong code, the same hat on a linked account, an entry aged past 180 minutes and past a 30-minute `rememberMinutes`, and stored account and set entries read under `'hat'`. `GET /hats` is checked to say the same as the switch. Unit cases cover a missing or non-text hat id, values outside the three, and keys that can't be spelled to read as another account and hat. The default and `'account'` write the account key and cover both sensitive hats; `'set'` writes the set key and covers the linked account. Startup: 15 bad values refuse, the three good ones and none pass. Mutation checks: dropping the hat id from either read, or from the write, fails tests.
- Gaps skipped: SQL adapters (the entry is a key in the session's existing JSON field, with no database-specific code); the code screen in a browser (the client reads `needsCode` per hat as before, and no client code changed); `rememberMinutes` itself isn't validated at startup (unchanged, outside this change).

## 2026-12-03: server linking after the sixth security review

- New promise: once the transaction a clean-up started in has ended, no database call made from that clean-up runs, one already under way included; it is refused with the ended-transaction message when the adapter looks up its transaction.
- Covered: `test/server-link.test.ts`, 59 cases now, 118 runs. Added: an account deleted in a host transaction that is rolled back right before the adapter deletes its member row, once with `req.transactionID` still set and once cleared; the delete fails, both member rows stay confirmed, the account stays, its session isn't revoked and no event goes out. Both fail every time without the pinning (the row is deleted outside the transaction), because the rollback is forced at that point and doesn't depend on timing. The cases return early without transactions, where there's nothing to pin. The review's probe of `bulkOperationsSingleTransaction` with a site hook refusing one account (F5) left every row in place in six of six runs, one of them refused by the new check.
- Collisions: when a write conflict ends the transaction, Payload's later calls in the same bulk delete are refused by the new check, and they now give the collision message. The existing case of an account deletion losing to a join failed with the ended-transaction message until then.
- Gaps skipped: single-transaction mode in this suite (the forced test covers the same gap directly; the probe checked the mode); SQL adapters, whose session list the check reads untested, as in the entries below; adapter calls outside the plugin's clean-up (Payload's own operation for the deleted document runs before the hook).

## 2026-12-03: server linking after the fifth security review

- New promises: in Payload's default bulk mode, a plain database error in one account's clean-up doesn't end the shared transaction, and every session revoked in what commits is reported, the failed account's included; the asker's note on a link request goes out before any work that depends on the address, so its timing is the same for a real address and a made-up one; the commit wrapper adds no wait to a commit with nothing held.
- Covered: `test/server-link.test.ts`, 57 cases now, 114 runs. Added: a bulk delete of four linked accounts with the first set delete failing at the database, checking the call answers with an error and the `sessions-revoked` count equals the sessions actually revoked (four of four deleted and revoked with transactions; fails with transactions when the events are dropped on the throw as on a64a5eb, three events for four sessions, matching the fifth review's probe F6). `test/hats.test.ts > answers no sooner than linkAnswerMs` is unchanged; it failed alone on a64a5eb on the reviewer's machine, and passes alone (six runs) and in the suite here. Of six full runs, five passed and one failed once on a test that wasn't recorded. With every database call slowed by 10 ms it failed before the fix (the note for a real address missed the window) and passes after; at 20 ms the work before the answer alone outlasts the 250 ms window, so neither address's note can arrive in time and the test's mail count reads leftovers from the previous request.
- Gaps skipped: `bulkOperationsSingleTransaction` mode (the README says it undoes the whole delete, as the review's probe showed; not in this suite); a host aborting a MongoDB session directly and then calling `commitTransaction` (documented in the README limits, outside what the plugin can see); a hanging handler delaying a commit by 2 seconds per held event (documented; the bound itself is covered by the hanging handler tests); the slowed-database check above (a one-off, not kept in the suite, because its result depends on the machine).

## 2026-12-03: server linking after the fourth security review

- New promises: with a transaction, a leaving's `unlinked` and `sessions-revoked` wait for that transaction to commit and are dropped when it's rolled back or its commit fails, so a bulk delete with one document losing to a join, or a site afterDelete hook that throws after the plugin's, reports nothing; once the transaction under the plugin's clean-up has ended (a sibling document in a bulk delete failed), the clean-up writes nothing more and throws a try-again message; without a transaction, events for what the clean-up did change go out even when it then fails; deleting an account rewrites only the sets it started.
- Covered: `test/server-link.test.ts`, 56 cases now, 112 runs. Added: a bulk delete of member rows and one of accounts, each with one document held at its set's delete while an approver joins that set, checking no event went out (also none while the other document had finished and the first was held), no session revoked, member rows still confirmed and accounts still there (both fail on e6bce98 with transactions, matching the fourth review's probe E2); a site hook refusing an account deletion after the plugin's (fails on e6bce98 with transactions); a dissolve whose set delete fails, which without transactions still reports the row and session it removed (fails on e6bce98 without transactions); an account deleted after another set's starter was already deleted, leaving both unrelated sets byte for byte as they were (fails with the old filter, on both modes). Without transactions the bulk and site hook cases check the clean-up stands and its events go out.
- Gaps skipped: Payload deleting a later document of a bulk delete after the shared transaction ended (that write is Payload's own, outside the plugin; said in the README limits); a host transaction never committed or rolled back holding its waiting events in memory (documented); SQL adapters for the new cases, as in the entries below. The earlier gap of a commit failing after the events went out is closed: events now wait for the commit.

## 2026-12-03: server linking after the second and third security reviews

- New promises: a set dissolving in another request at the same moment as a join leaves nobody alone; the undo removes the call's rows before putting invitations back, so a `failed` answer never leaves a link standing, and says when an invitation stayed canceled or the rows may remain; a promise transaction id is waited for, and one that rejected writes nothing; a leaving (a link row or an account deleted) sends `unlinked` and `sessions-revoked` only after its whole clean-up, the dissolve included, so one undone by a collision sends nothing; a plugin write refused for a collision fails with a message saying a linked set was being changed and to try again.
- Covered: `test/server-link.test.ts`, 51 cases now, 102 runs. Added: a dissolve in another request held after reading the set, just before deleting its record and just after, while an approver joins (all six runs fail on 0e8b422, and the second review's probe R6 hit the race four times in six); an invitation that can't be put back with `approve: true`, leaving no rows and a retry that links afresh (probe R7); an undo whose row removal fails; a resolved and a rejected promise as the transaction id; a link row delete and an account deletion each losing to an approver's join, with no event, the switched session through the leaving account still standing, the leaving row kept and the try-again message (both fail on f4ae306); no event sent while a delete is still running (fails on f4ae306). Without transactions the same two cases check the delete goes through and its events follow.
- Gaps skipped: a commit that fails after the held events went out (they are sent at the end of the hook, still inside the delete's transaction; Payload has no after-commit hook, and MongoDB reports these conflicts at the write; said in the README); the dissolve race inside a host's own transaction (the same write conflict, in a longer window; documented); the same race through the email confirmation endpoint, which doesn't write the set's record yet (listed in the CHANGELOG); SQL adapters, as in the entry below.

## 2026-12-03: server linking (`linkAccounts`, `approveLink`, `checkLinks`)

- New promises: two accounts link from server code with the plugin's own checks and no option that loosens one; rows come out confirmed with no token, or approved by a signed-in approver outside the set; a repeat writes nothing; every refusal writes nothing and fires nothing; a caller who can't approve learns nothing about accounts or rows; a failed `blocked` check refuses with link wording; the call joins the host's transaction and never writes outside one that has ended; without a transaction, a failure undoes the call's rows and puts released invitations back; a set that dissolves mid-join leaves nobody alone; events carry ids only and `source: 'server'`, and a hanging handler holds a call for one bounded wait; `checkLinks` lists rule-breaking sets by id and changes nothing.
- Covered: `test/server-link.test.ts` (42 cases, each on MongoDB with and without transactions, 84 runs): every reason with a snapshot before and after; non-exact ids; answers from `canApproveLinks` and `blocked` that aren't exactly what's needed, with the link wording checked; one identical `notApprover` answer for a confirmed, lone, missing and miscapitalized account through both functions; an approver in the set, joining it or signed in through it; extra input keys; events by exact keys; throwing and hanging handlers, including five events in one call held under two waits; injected failures at each write; a second invitation release failing with the first put back exactly; a set dissolved just before the joiner's row; a host transaction rolled back after the call; a database error inside a host transaction (the host's own write gone, `req.transactionID` cleared, the message saying so); a transaction already rolled back before the call, for both functions; racing calls; an account deleted mid-call; `checkLinks`. These came partly from the security review's probes (P1 to P9), which found the dissolve, transaction, check-order, wording and event-wait gaps fixed in the same pass.
- Gaps skipped: SQL adapters (only the MongoDB adapter is installed here; the ended-transaction check reads the SQL adapters' session list untested, said in the README and CHANGELOG); whether the after-write recount catches every concurrent fill when the host holds one MongoDB transaction across many calls (snapshot reads inside a long host transaction can't see another call's rows; documented as unknown in the design); an undo failing inside an aborted host transaction (Payload has already rolled the rows back there); a host's real write paths (the host's own tests).

## 2026-12-03: the switch note belongs to one account and shows once

- New promises: the note is shown only to the account that switched, wearing the hat it put on; a note for another account or hat, a note with no account or hat (one saved by an older build included), and a note read while signed out or while the site can't say who is signed in are removed unshown; a note the browser refuses to remove shows once, by a shown marker written over it and the page's own record; with removal and writing both refused, it shows once per page load until it is 60 seconds old, and never to another account.
- Covered: `test/switcher.test.tsx > the note after a switch` (14 tests, 8 of them new, under node with fake in-memory storage): four mismatched readers with and without `keep`, no reader, seven notes missing an account or hat, a numeric id, removal that throws, removal that does nothing, `keep` then drop with removal failing, and removal plus writing refused across two page loads and past 60 seconds. Each checks the result and what is left in storage. `test/a11y.test.tsx > the note belongs to the account that switched` (3 new tests, jsdom, stubbed `GET /hats`): another account, signed out, another hat and a 500 answer show nothing and leave storage empty; no request is made when no note is waiting. The existing dismiss, focus and scroll padding tests now run with a matching reader. 238 in the suite.
- Gaps skipped: a real browser with storage blocked (the fakes cover the same calls); two real accounts on one tab against a running site (the reader comes from the same `GET /hats` the server tests cover); a second tab switching hats inside the 60 seconds (the hat check drops the note, covered by the mismatched-hat case).

## 2026-12-02: the switch note survives blocked storage

- New promises: a good note is still returned when the browser refuses to remove it; stored JSON that isn't a note (`null`, a number, a string, a list, `true`, an object without a hat or time) is removed on purpose, so a bad note never stays behind
- Covered: `test/switcher.test.tsx > the note after a switch` (2 new tests, 227 in the suite), run under node with made-up notes and a fake in-memory storage whose removal throws. No jsdom and no real browser storage.
- Gaps skipped: a real browser with storage blocked (the fake covers the same calls); the page-level behavior after a note is dropped, which the existing switch-note tests cover.

## 2026-12-02: hook wrappers carry the original

- New promises: every foreign hook is still wrapped to run with the marks off; each wrapper carries `Symbol.for('extantape.hook.original')` pointing at the root original, also after double wrapping; own hooks are left alone; a marker that loops back, in one function or a circle, doesn't hang startup.
- Covered: `test/unwrap.test.ts` (wrapper carries the root, wraps once, runs unmarked, own hooks untouched, loop cases). The security review also ran probes: foreign hooks already carrying the key (still wrapped and unmarked), 50 re-wraps, a 1,000,000-step chain, a throwing getter (startup fails closed). The cycle probes found the hang the new test now covers.
- Gaps skipped: a real run beside Playlists (not a dependency of this repo; Playlists tests a simulated wrapper); SQL adapters (no database code in this change).

## 2026-11-29: hidden hats

- New promises: a hidden hat isn't in the switch, its Back to or `GET /hats`; a switch into one is refused through the endpoint and `switchSession` with the unknown-hat answer, before any code; a linked switch that names no hat never picks a hidden or wider hat; any value but a missing `hidden` or `false` hides; a session keeps a hat hidden after it was put on, and the fallback is unchanged; without `hidden` nothing changes.
- Covered: `test/hidden.test.ts` (19 cases, in-memory MongoDB): refusals through both paths with the session left unchanged, a hidden sensitive hat refused before any code check, seven non-boolean values, a worn hat hidden later, a hidden narrowest fallback, a hidden full set, the default and site `showSwitch`, and the linked default pick with the narrowest hat offered, hidden and all hidden. `test/switcher.test.tsx` (6 cases): `currentHatOf` with `wearing`, no Back to, `shownGroups`, the rendered rows and fieldsets, and identical markup without `wearing`. `test/a11y.test.tsx` (4 cases, jsdom): the trigger names the hidden hat, focus on open lands on the first drawn row, the empty current group is skipped, no empty group. `test/upgrade.test.ts`: a linked switch with no hat still wears the narrowest on a 0.4.0 set. Mutation checks: dropping the server refusal, or the check on the default pick, fails tests.
- Gaps skipped: SQL adapters for the new cases (the change is in the shared switch core and the menu, with no database-specific code); a real browser and screen reader (jsdom covers focus and roles); the admin header in a running admin (it renders the same `HatSwitcher`).

## 2026-11-27 (review round five): 0.4.0 databases, injected failures, foreign hooks

- New promises: a MongoDB database left by 0.4.0 starts with `ensureIndexes: true` and keeps every index; a database failure in the clean-up after an account delete, in an unlink or in an approver's member delete answers with an error (a single delete with a transaction is undone; a bulk one can leave the failing account's rows, a documented limit); a switched session whose signed-in account is gone is refused; no hook outside the plugin's own runs with its mark; switch and unlink refuse the text `null`.
- Covered: `test/upgrade.test.ts` (2 cases, MongoDB only): the 0.4.0 index set, captured from a database 0.4.0 started on, built with the driver, then this build started on it and every index compared; a switch, unlink and delete in a set written as 0.4.0 wrote it. `test/failures.test.ts` (12 cases, run on MongoDB with and without transactions and on SQLite): six injected failure points in the account clean-up, two in an unlink's dissolve, one in an approver's member delete, a switched session after its account is deleted straight from the database, `null` and `undefined` ids with a member row that has no account, and another plugin's member hook, a users read hook and a field read hook all trying to write `hat-requests`. On the previous commit 25 of the 26 MongoDB runs and 10 of the 12 SQLite runs fail.
- Corrected: round four's 17 of 20 delete runs failing on the commit before it; a review rerun found 15, which is the reproducible count.
- Gaps skipped: Postgres and `migrate:create` (no Postgres in the test setup); a real MongoDB server and `autoIndex` off (the index test builds indexes itself, and with `autoIndex` off building them is a host step); a failure injected in a bulk delete of several accounts (Payload's own bulk behavior, documented as a limit); the expiry sweep's errors (best effort by design, logged).

## 2026-11-27 (review round four): deletes that fail or happen, handlers, marks, exact ids

- New promises: a delete that doesn't happen changes no link records; a delete that happens leaves nothing pointing at a missing account or set, in bulk too; no event handler can block or undo an account delete; a site callback never leaves the plugin's mark on; unlink takes only an exact id.
- Covered: `test/delete.test.ts` (10 cases, run on MongoDB with and without transactions, and on SQLite by hand): refused by another plugin, with `disableTransaction`, by access; bulk with one refused; bulk two of three and all three in one set; throwing and never-finishing `sessions-revoked` handler on a child's account; the site's afterDelete throwing; a plain single delete. An invariant check walks every row for references to missing accounts or sets. In `test/hats.test.ts`: two mark tests, exact-id unlink, a throwing `unlinked` handler. `test/numeric-ids.test.ts` now spies on what the plugin passes to Payload. On the previous commit all four new main-suite tests fail, and 17 of the 20 delete runs; the three refusal runs that pass there stay as regression guards.
- Corrected: the round-three line said the numeric-ids file proved the id type through Payload's relationship checks on MongoDB. It didn't: MongoDB accepts a string there, so it passed on the old code. The spy now fails on the commit before the fix.
- Gaps skipped: a database failure in the middle of the clean-up (documented limit, needs fault injection in the adapter); Postgres; an approver's bulk delete of member rows (unchanged path, not part of this review).

## 2026-11-27 (review round three): number ids, SQL deletes, handler bounds, the mark on callbacks

- New promises: relationships hold the account's own id type; deleting an account works on SQL; a link event handler can't hang or 500 the confirm page; host callbacks never see the plugin's mark.
- Covered: `test/numeric-ids.test.ts` (number-id users on in-memory MongoDB: request, both confirmations, the set and an account delete, plus `relId`; it only proved the id type once round four added the spy); in `test/hats.test.ts`, "a handler’s error has a name that throws", "handlers never finish", "without the plugin’s mark". The whole main suite also ran once by hand on SQLite (`HATS_DB=sqlite`), 79 passing, the MongoDB write-count test skipped.
- Fixed: the flaky timing test now waits for the request's background work (`linkWorkSettled`), no longer a sleep.
- Gaps skipped: Postgres and `payload migrate:create` (no server here; SQLite covers the id type and foreign keys); a startup check for the `holds` index with `autoIndex` off and calls inside a caller's transaction (documented limits, no code to test); a stranger holding an invitation (unchanged behavior, documented).

## 2026-11-27 (review round two): concurrent requests, failing handlers, the plugin's mark

Suite: 135 tests before, 138 after (same setup).

- Promises: one open invitation per account holds when many requests arrive at once, kept by a unique `holds` key in the database; every request makes the same writes; a throwing `onEvent` handler can't turn a confirmation into an error, leave it half done or skip `link-confirmed`, and its log line carries no details; server code can't pass as the plugin through `context`.
- Covered: "link requests after review": six concurrent askers over five rounds; throwing handlers on `link-requested` and `link-confirmed`, at confirmation and at ask time; string markers in `context` refused. The write-count test now expects a create and an update for every kind of address. All fail against the previous commit.
- Gaps skipped (and why): a SQL adapter (no SQL adapter in the dev dependencies; the field is a plain unique text column); a real MongoDB deployment and `autoIndex` off (the in-memory replica set builds the same unique index).

## 2026-11-27 (later): upgrading from 0.4.0, and the follow-up fixes

Suite: 124 tests before, 135 after (same setup).

- Promises: a site on 0.4.0 with linking on keeps its approved sets and pending requests working; 0.4.0 event handlers get the same shapes; one open invitation per account; only the plugin writes `hat-requests`; a deleted account frees no limit; a racing confirmation fails closed with a page, never a 500; `linkAnswerMs` stays a real wait; a confirmation can't land in a set the invitation came before.
- Covered: "upgrading from 0.4.0 with linking on" (5 tests, on rows written the way 0.4.0 wrote them) and "link requests after review" (6 tests). Each new behavior fails against the previous commit.
- Gaps skipped (and why): a SQL adapter migration (the collection is plain fields and Payload generates the table; worth one run on a throwaway SQLite before release); the admin screens and `LinkedAccounts` in a browser (unchanged code, and the client tests cover it); an age check (a design question, not built).

## 2026-11-27: a link request answers the same way whatever the address

Suite: 115 tests before, 124 after (`npx vitest run`, real Payload 3.92, in-memory MongoDB, made-up accounts).

- Promises: the asker can't tell whether an address has an account, or what state it is in (missing, existing, locked, unverified, linked, waiting on another request, a minor, their own), from the answer, their emails, `GET /hats`, Local API reads with access on, the writes made, the open-request count, a second request, or the time taken; only an account that can be linked is invited; nothing joins a set before it confirms; request tokens work once, expire and are cleared when the invitation fails; no set passes `maxLinked` at confirmation or approval; an unconfirmed asker can't be unlinked or seen by the invited account; deleting an account removes its requests.
- Covered: "a link request answers the same way whatever the address" (4 tests: the eight-branch comparison with write counts, the pending cap, the answer time with slow, hanging and failing sends, and a reported median) and "confirming a link request fails closed" (5 tests). The linking tests were updated for the new order. All 9 new tests fail against the previous code (checked on a scratch copy with the old `src`).
- Timing is asserted by structure: no answer before `linkAnswerMs`, and the answer doesn't wait for an invitation still in flight. Wall clock is measured once and reported in the changelog, not asserted.
- Gaps skipped (and why): GraphQL reads of `hat-requests` (its access is `never` on every operation, the same rule REST and Local API tests already prove); a real mail server and a serverless host (outside a unit suite; the README says to keep `linkAnswerMs` above the slowest send).

## 2026-11-22: stepUpWhen, the redesigned switch and the accessibility fixes (0.2.0 to 0.3.1)

- Promises: only gaining roles asks for a code; `stepUpWhen` failing, rejecting or answering anything but false asks for a code, and a site with no second factor on that account still refuses; a code covers its own account unless `rememberPer` is set, then a set for three hours; `steppedUp` is reported only when a code was given; safe hats switch on a tap and sensitive ones confirm; the switch, the note and the account page meet WCAG 2.2 AA (live region present while empty, focus after Dismiss, Unlink and refusals, focus ring and border tokens for 1.4.11, a 32px minimum target for 2.5.8, no English defaults left when every text is replaced).
- Covered: `test/hats.test.ts` (step-up and memory), `test/switcher.test.tsx` (the switch), `test/a11y.test.tsx` (each accessibility fix).
- Gaps skipped (and why): the release commits only changed version numbers.

## 2026-11-11: `limit` and `blocked` fail closed

Suite: 24 tests before, 26 after (`npx vitest run`, same setup). Finishes the two items raised below.

- **The change.** `limit` now goes through `exactlyTrue`, so only `true` allows a link request; `1`, `'yes'`, `{ valid: false }` and a throw or rejection get 429 `tooMany`. `src/access.ts` adds `blockedBy`: only `null` or `undefined` goes ahead, a non-empty string is the site's reason, and anything else (`''`, `false`, `1`, an object, a throw, a rejection) refuses with 409 `blocked` and a general reason, never a 500. It guards switch, link and unlink.
- **Tests.** "refuses a link request unless the site's limit answers exactly true…": the six `NOT_TRUE` answers each get 429 `tooMany`, no mail, no rows; `true` sends both emails. "refuses switching, linking and unlinking unless blocked answers null…": those six plus `''` and `false` each refuse all three endpoints with 409 `blocked`, the hat unchanged and no mail; a string reason is shown; `undefined` and `null` switch.
- **Mutation checks.** 5 mutations, each a Python string replace restored byte for byte (SHA-256 checked). All 5 fail the suite: the old truthy `limit` check; `limit` with no catch; the old `blocked` call site; `blockedBy` rethrowing; `blockedBy` letting falsy answers through.
- **Skipped.** `showSwitch` only hides or shows the switch for accounts that already hold the hats; left as it is.

## 2026-11-11: only an exact `true` passes the site's checks

Suite: 22 tests before, 24 after (`npx vitest run`, real Payload 3.92, in-memory MongoDB, fake second factor). From an access sweep.

- **The change.** `src/access.ts` has `exactlyTrue`: only `true` passes, and a thrown or rejected error is a no. It now guards `canApproveLinks` (link approval, and reading and deleting link rows), `stepUp.available` and `stepUp.verify`. Before, each took any truthy answer, so a verifier returning `{ valid: false }` passed the second factor.
- **Tests.** "refuses a step-up when available or verify answers anything but true…": `1`, `'yes'`, `{ valid: false }`, a resolved object, a throw and a rejection each get 403 with `setUpTwoStep` or `wrongCode`, the hat stays narrow and nothing is remembered; `true` switches. "refuses link approval, and reading the sets…": the same six answers refuse approval and reading with 403, and the row stays confirmed; `true` approves.
- **Mutation checks.** 5 mutations, each a Python string replace restored byte for byte (SHA-256 checked). All 5 fail the suite: truthy passing in `exactlyTrue`; errors rethrown; the old truthy check put back at `canApproveLinks`, `available` and `verify`.
- **Skipped.** `limit`, `blocked` and `showSwitch` weren't in the sweep's findings and keep their documented behavior: `limit` already refuses when it fails, and `blocked` refuses on any reason. Raised for the lead: `limit` still passes any truthy answer, and a `blocked` that throws escapes as an error.

## 2026-11-09: server side built

All in `test/hats.test.ts`, against a real Payload 3.92 on an in-memory MongoDB replica set, with a made-up role ladder and a fake second factor.

| Promise | Test |
| --- | --- |
| A hat narrows `req.user` for the Local API, REST and GraphQL | "starts in every role…", "narrows the user REST and GraphQL requests are built with" |
| Whitehat canary: an administrator wearing Member reads no admin-only records | "starts in every role…" |
| Hat state never appears in a response | "starts in every role…" |
| Switching up needs the second factor; a wrong code is refused; a good one is remembered, then asked again after 3 hours | "asks for the second factor…" |
| No second factor, no sensitive hat; no hat the account doesn't hold | "refuses a sensitive hat…" |
| A missing or stale hat falls to the narrowest; `wear()` can't widen or keep a sensitive hat | "falls to the narrowest hat…" |
| The switch is hidden and refused where there's nothing to switch to; refused while masquerading | "hides the switch…" |
| Both emails confirmed, approver outside the set, tokens single-use, mail scanners confirm nothing, rows can't be rewritten | "needs both emails confirmed…" |
| Expired links refused; a request reveals nothing about other accounts | "refuses an expired link…" |
| At most 4 accounts, one set per account | "holds at most four accounts…" |
| Switching only within an approved set; the old session ends; the target's own code; credit goes to the target | "switches within an approved set…", "refuses accounts outside the set…" |
| Revocation on unlink, an approver's delete, a lost role, and a missing membership | "ends switched sessions…" |
| Events for the audit log | "records who did what…" |

- Gaps skipped: an account deleted while switched into (same revoke path as a lost role, covered there); logout cleanup of the session record (housekeeping, nothing to leak).
- Client (`test/client.test.ts`): the calls read Payload's error shape and the plugin's own, ask for a code when told to, and say plainly when the site can't be reached; status wording. The set shown to a requester hides an account nobody has confirmed (in "refuses an expired link…").
- Browser pass, 2026-11-09, a local copy of a real site with made-up accounts (Playwright + axe, WCAG 2.2 AA tags):
  - Keyboard open, Escape back to the button, Tab through choices.
  - Switch to a linked account. Wrong code refused; a real TOTP code accepted.
  - Linking section in light and dark. Approval through Payload's form sets Approved By.
  - axe: 0 on the plugin's parts. Fixed on the way: dark-mode contrast, the code wording when acting through another account, the panel's wrapping in the admin header, and a readable set title instead of an id.
  - Payload's own form widgets (react-select, date picker, field descriptions) show axe findings on every collection; not ours.
- Not tested: a real screen reader, real email delivery.

## 2026-11-26: switchSession

- New promises: one shared switch for the endpoint and `switchSession`; acts only for `req.user`; no check can be skipped; hook errors refuse; one code covers the set for `rememberMinutes`; going down to the signed-in account needs no code.
- Covered in `test/hats.test.ts` ("switchSession and the endpoint share one switch", "a gain-based stepUpWhen across a person's set"): every refusal (blocked, notLinked, notAvailable, chooseHat, needsCode, wrongCode, setUpTwoStep, noSecondFactor) gives the same status and reason through both, and passes with the guard lifted; no user and no session state; same cookie attributes and session effects; the same-origin POST rule (a GET, a missing method, a foreign Origin, cross-site and same-site Sec-Fetch-Site, plain-object headers and no headers all refused as `notPost` or `crossSite`; the site's own origin passes); a locked account refused as `locked`, and an unverified one as `unverified` when the collection verifies emails; a user from another collection refused on its own; ignored skip options; throwing verify, available, blocked, stepUpWhen, showSwitch, hatsOf; expiry at 179 and 181 minutes and a 30-minute setting; per-account memory; blocked and unlink while switched.
- Gaps skipped: a real browser and Origin behind a proxy that rewrites the URL (requests are built by hand); a throwing `onEvent` (reported as a failed switch after the session moved; an audit hook that throws is the site's bug).

## 2026-12-03: release 0.7.0 limits

- Gaps skipped, said in the 0.7.0 CHANGELOG: SQL and Postgres adapters (the pinned calls and the ended-transaction check run on MongoDB only); host-transaction races; a second loaded copy of the module, which would take the process-wide wrapping marker as done and skip its own pinning.

## 2026-12-13

- Gaps added to coverage in `test/pageTheme.test.ts`. The endpoint tests pin the original HTML and cover both palettes, partial palettes, malformed color fallback, the error, refusal and success pages, and response headers.
- Skipped browser rendering and visual contrast checks. Palette fallback and odd theme values were added after the MFA review found the same gap there.

## 2027-01-01: step-up code limits and same-site checks

- New promises: 5 wrong codes per person and account in 15 minutes, then `tooMany`, a good code included, across a new sign-in and a second server instance; a good code clears the count; tries sent together can't pass the limit; `stepUp.challenge` at most 5 times in the window; link, unlink and decouple refuse a cross-site request.
- Covered in `test/code-limits.test.ts` (new): each promise above, with two instances on one database, and 15 tries sent at once.
- Changed: the `verify` answers loop in `test/hats.test.ts` clears the try count between its six answers, since six wrong codes now pass the limit. Each answer is still checked.
- Gaps skipped: SQLite for the new counts (the rows use fields every adapter already has); a host transaction rolling back around `switchSession` (the rows are written without the request, by design).
