# Phase 1 rules spike: verdict (Thu 17 Dec 2026)

**Since the integration (18 Dec 2026)** the spike's rules (`lib/`) and suites (`test/spike-p1/`) are gone; they are in the history up to commit cd89852a. This verdict stays, because the contracts cite it. Every case is tested on the generated rules now: see "Where each case is tested now" at the end.

**Two of the 18 items are partly "no". Both have a fix that was tested and works.**

- **A10, a security hole in the planned chat rules.** A hostile client can put its own words under another player's name, in the lobby, in a match and in DMs, and then report that player with evidence the rules accept. The plan's fallback covers only the staff badge. The fix: check the author, time and name on the row itself ("Ring slots can be written field by field").
- **A13, the one-line text regex.** The one in `drafts/social.md` §3 (S3) and the plan's own fallback (`/^.*\S.*$/`) are both rejected by the rules compiler. The fix: a replacement regex ("The one-line text regex").

**Everything else is yes,** the gate items A1-A7 included, so no gate fallback is needed. B2 and B4 asked for information; their answers are in the table.

**Three smaller rule changes are recommended:**
- A2, p1-rules-ranked: let anyone signed in delete a lock that is already gone. Without it, one missing lock refuses a whole apply or a whole dispute.
- A12, p1-disputes and p1-rules-social: two small holes in the sketches. A player can forge the admin's review of its own dispute, and two nodes take a string of any length.
- A12, p1-rules-ranked: no new dispute once there is a ruling.

All but the last are one option set, `FIXED` in `lib/index.mjs`. They add 983 B to the file.

## How it was run

- **Suite:** Scape's own emulators, project `demo-scape`: Auth 127.0.0.1:9199, database 127.0.0.1:9100 (hub 4410). firebase-tools 15.38.0, **database emulator v4.11.2**. firebase JS SDK 13.4.0, vitest 5.1.2, Node 24.14.0. Every answer here comes from this suite.
- **Command** (from `bot-demo/`; the suites skip when the two FIREBASE variables are unset):
  `env FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 VITE_FB_DATABASE_PORT=9100 VITE_FB_AUTH_PORT=9199 nice -n 19 npx vitest run test/spike-p1 --maxWorkers=1 --reporter=verbose`
- **Rules under test:** `tools/rules/spike-p1/lib/*.mjs`, the plan's sketches written with Phase 0's `tools/rules/lib/expr.mjs`. `buildP1()` joins all Phase 1 modules to the unchanged Phase 0 ones, so nearly every check runs against the whole tree. They are spike code: the rules agents write their own.
- **Time:** the test limits (dispute window 2,000 ms, turn 3,000 ms, turn window 9,000 ms). Deadlines are real sleeps; client clocks in deny cases are off by 1,000 ms either way.
- **Tokens:** A5, A7 and B1-B4 use real Auth-emulator users (password accounts, guests and linked guests). The other checks use synthetic tokens with `sign_in_provider` set to `password` or `anonymous`.
- **Result:** one full run of the 19 suites named below passed, 190 tests in 81 s. Added after it, each run on its own and passing: `sweep.test.ts` (3 tests, no emulator) and the sixth test of `b4-live-reads.test.ts`. `npm run typecheck` and `npm test` (without the emulator variables) pass too.
- **Not covered:** production. The emulator probably shares production's rules code, but nothing here proves it.

## Answers

| Item | Answer | Evidence | What it means for the design |
|---|---|---|---|
| **A1** finality never goes back | **YES** | `a1-finality.test.ts`, 12 tests.<br>• Control, Phase 0 rules: the loser's dispute is refused, then **accepted after one presence write** (review finding P2 reproduced).<br>• v2 rules: refused after the window, and still refused after presence goes on, off and on again. Inside the window it is allowed whatever presence says (5 variants).<br>• Server time: accepted 1,500 ms after `claim.at`, refused 2,110 ms after it (window 2,000).<br>• 18 kinds of hostile write by each player: none reopens a final result.<br>• Random walk, 8 matches and 240 writes across the window edge: FINAL went false to true 4 times, **true to false 0 times**.<br>• `ok` + apply land in one update; refused with a forged `ok`, the claimer's own `ok`, or `ok` + dispute. | Use FINAL v2 of PLAN §3.3 as written: `finalV2()` in `lib/matches2.mjs` (no presence, no head). No write-once `result/final` marker is needed.<br>`abandon`, `noreveal`, `noancient` and `concede` are final at once, so nobody can dispute them. `game` and `afk` wait for the window or for `ok`. |
| **A2** the 15-path apply | **YES** | `a2-apply.test.ts`, 20 tests.<br>• The plan's worked example lands with the exact rows (1250 to 1231, 1180 to 1199), plus 10 other combinations.<br>• **230 applies with one thing wrong** (151 wrong values, 57 missing fields, 11 extra fields, 11 missing paths): all refused with `PERMISSION_DENIED: Permission denied`, and the database did not change by one byte.<br>• Both players applying at once, 10 times: exactly one lands each time.<br>• Time per apply under the full rules: median 5.4 ms, p95 7.6, max 12.6 (n = 40). The same paths with open rules: median 0.5 ms. Limit in the plan: 200 ms.<br>• Payload 1,168 B.<br>• Missing `config` values refuse it cleanly. | Keep the one-update apply and SP inside it.<br>The optional lock deletes need care: see "The lock deletes" below. |
| **A3** config lookup by written key | **YES** | `a3-config-lookup.test.ts`, 4 tests.<br>• 66 pairings at both ends of all 33 rows pass; 260 wrong rows or gains are refused.<br>• A missing row, a row without `lo`, `hi` or `g`, a text bound, no table at all and 19 malformed keys are refused, and the right key passes straight after each. | Keep the table in `config/elo/rows`. Keep `qa.matches(/^r[0-9]{2}$/)` **in front of** the lookups: without it an odd key is still only refused, but a key with a slash walks to another node. |
| **A4** `limitToLast` query rules | **YES, all 8 shapes** | `a4-limit-to-last.test.ts`, 34 tests.<br>• `lb` by `r` (100), `history` by `at` (50), `chat/g/m` and `dm/…/m` by `s` (50, the DM under wildcard parents), `freq` by `at` (50), reports (100), `mod/log` (200), `mod/disputes` (100).<br>• Each: `get()`, live `onValue`, child events, and `endAt` and `endBefore` paging without gaps or repeats. Rows with the same value sort by key (checked on one list).<br>• Refused each time: no limit, limit + 1, `limitToFirst`, another order, the plain node, a stranger, nobody signed in. | No negated sort keys.<br>Rule shape: `query.orderByChild === 'at' && query.limitToLast !== null && query.limitToLast <= N`. Results arrive in ascending order, so the UI reverses them.<br>Every queried node needs its `.indexOn`: without it `get()` fails with `Index not defined, add ".indexOn": "at", for path "/x", to the rules`, while a live listener only warns and downloads the whole node. |
| **A5** the email in the token | **YES** | `a5-email-key.test.ts`, 15 tests, 3 of them on **real tokens** (a password user, a linked guest, two spellings of one inbox).<br>• `toLowerCase`, `replace`, `endsWith`, `beginsWith`, `matches` and `.length` work on `auth.token.email` and give the same key as the client's `emailKey()`.<br>• `Spike-….Dotted@test.invalid` arrives lowercased in the token and claims `spike-…,dotted@test,invalid`.<br>• Gmail: dots, capitals and `googlemail.com` all meet at one key; a second account is refused.<br>• Refused cleanly: before verification, a guest, provider `custom`, `+` addresses, and 10 addresses that are not valid keys (`#`, `$`, `/`, `[`, `'`, `ü`, no `@`, empty, 800 characters). | Keep the inbox rule (D4).<br>The Gmail branch ran on real tokens only with `test.invalid` standing in for `gmail.com`; the real Gmail domains ran on synthetic tokens. It is the same expression with another literal.<br>`EMAIL_PLAIN` (PLAN §4.3) also refuses `'` and non-ASCII letters, so the planned message "it has a '+', or another Scape account uses it" is wrong for an address like `o'hara@x.org`. Say "has a character we can't use". |
| **A6** `replace()` and the fold | **YES** | `a6-replace-fold.test.ts`, 12 tests.<br>• `replace()` replaces **every** occurrence, left to right, without overlaps, and takes both arguments as plain text (no regex, no `$1`).<br>• The whole fold gives the same key as the client for 16 names, through the real claim update. | One `.replace()` per pair, no repetition. The fold costs 119 B each time it is used. |
| **A7** the presence name | **YES** | `a7-presence-name.test.ts`, 6 tests, real users.<br>• Armed before the first online write (the order in `presence.ts`), fired by a dropped connection: `on: false`, name and status kept.<br>• The same when the profile is deleted between arming and firing, when the connection drops before the first online write, and when a guest links and picks a username while the handler is armed.<br>• A guest, another account and an account without a username can't take the name, in any spelling.<br>• Control: with the check on the **row** instead of the `n` child, the fired update is refused and the player stays "online" for good. | Keep the check on `presence/{uid}/n` only, never on the row.<br>The name is compared with the profile as it was **before** the write, so claim the username first and write presence after it; both in one update are refused.<br>After a profile is deleted, writing the full row with the old name is refused: the client must fall back to its Guest name. |
| **A8** expression forms | **YES, all of them** | `a8-expressions.test.ts`, 11 tests.<br>• `'k' + (s % R)` for **every** `s` from 1 to 1,200 and rings of 500, 100, 32, 8 and 4: one slot each, `k0` at every multiple, never `k1.0`. Wrong slots are refused around each wrap (the next one, the previous one, other spellings).<br>• Also right for large `s`, up to 9,007,199,254,740,991, and `'g' + s` (the delete log key) stays plain digits that far.<br>• `newData.val() === (x === $uid)`, `-x` and `0 - x` (missing or text `x` refuses), ternaries that return a path fragment on both trees, `$s === root…val()`.<br>• String `<` between `$` variables or data: 256 pairs, all as in JavaScript. | Use the forms as the plan writes them. The head does not need to carry the slot index.<br>A missing winner or season compares as "not equal" and does not crash the rule.<br>`$lo < $hi` works, so the rules can keep `dm/{lo}/{hi}` to one thread per pair, as SOCIAL.md asks. |
| **A9** head v2 | **YES** | `a9-head-v2.test.ts`, 8 tests, real waits.<br>• Start marker: only `na: 0, nb: 0, ws: now`; a v1 head is refused.<br>• Moves: 11 wrong counters or windows while the turn stays, and 4 when it changes hands, are all refused.<br>• `claimTimeout` branch 1: refused before 3,000 ms, accepted after.<br>• Branch 2: a staller acted 7 times, each inside the 3 s deadline. The opponent's claim was refused at 7, 1,526, 3,037, 4,550, 6,066 and 7,582 ms and **accepted at 9,067 ms** (`windowMs` 9,000). Each further timeout is immediate until the turn changes hands.<br>• Budget: action 29 passes, 30 is refused. `concede`, `claimTimeout` and `claimAbandon` work past it.<br>• Two tabs sending the same seq: one lands, 10 of 10, counters exact. | Use PLAN §3.7 as written: `headRules()` in `lib/matches2.mjs`.<br>The client must send the **old** `ws` while `toAct` stays the same, and a server timestamp when it changes; either mistake refuses the move. |
| **A10** rings and staff actions | **PARTLY: three parts yes, one no**<br>Staff delete pair: yes.<br>Closing a report later: yes.<br>The newest message can't be changed: yes.<br>**Overwriting a slot leaves nothing old behind: NO.** The plan's fallback is not enough; the fix below works. | `a10-rings-mod.test.ts`, 24 tests.<br>• Delete pair: a delete lands only with its exact `mod/log/g{s}` entry. 18 wrong attempts are refused (delete alone, log alone, other text, author, sequence, slot, key, clock or act, one log for two messages, a replacement text, the author, a guest).<br>• Report: staff close it after the quoted message was overwritten; only once. Control: with the evidence in `.validate` instead of `.write`, closing it is refused.<br>• Newest message: 9 ways to edit, remove or skip it are refused.<br>• **Field by field, with the rules as planned, all of these were accepted:** Eve's text under Vic's `by` and `n`; a text with the old staff badge; forged messages in a match and in DMs, each followed by an accepted report against Vic; a lobby post that keeps the head's old `at` and so skips the global gap; a guest and a muted player "typing" by keeping an old text.<br>• With the row checks, all of them are refused, and normal posts pass, written whole or field by field. | Put the checks on the **row**, see below. Cost: 742 B.<br>Keep the report's evidence in `.write`, and the delete log as planned. |
| **A11** wallet arithmetic | **YES** | `a11-wallet.test.ts`, 6 tests.<br>• Two players without a wallet get exactly 40 SP (win + first win of the day) and 10 SP. 23 other amounts, days and shapes are refused.<br>• `config/sp` missing, incomplete or not numbers (8 forms): refused, no crash, and the next apply lands.<br>• The player ids from the root meta work inside new-tree paths; a meta without one of them refuses cleanly.<br>• A damaged wallet row refuses the apply until it is repaired.<br>• Nobody can write a wallet outside an apply, admins included. | No need to seed wallets when a rating is created. Use `data.exists() ? old : 0` as planned.<br>If a wallet row is ever damaged by hand, both players' apply waits until it is fixed. |
| **A12** dispute records | **YES to the question. Two holes found next to it.** | `a12-dispute-records.test.ts`, 8 tests.<br>• Ranked: the record sees the dispute of the same update. Each of the 6 paths is refused without the others. 9 wrong records are refused.<br>• Casual: the dispute passes alone for guests and accounts, with all 7 reasons. The record passes in the same update or later, never before, and needs an account and a fresh `disp` stamp.<br>• The opponent's `rk/dz` count can't be read, so a real client can't write "old + 1". `increment(1)` works: the rules see the result, and `increment(2)` is refused.<br>• Holes: see "Two small holes" below. | The contract agent's builder already uses `increment(1)`; this confirms it.<br>After a ruling, even one that was applied, the other player can still add a dispute. No rating, SP or count changes, but the match comes back into the admin list. Add `!root…/result/ruling.exists()` to the dispute rule (60 B, tested). |
| **A13** message text | **PARTLY: the planned regex and its fallback don't compile. The replacement works.** | `a13-text.test.ts`, 7 tests.<br>• `\s` and `\S` in a rule regex: `Illegal regular expression, 'whitespacechar' not found`.<br>• **The trap:** `\n`, `\x1f` and `\u0000` in a rule regex compile but mean plain letters. `[^\n]` refuses the letter n. `[^\u0000-\u001f]` refuses every character from `0` to `u`, so nearly all text, and lets line breaks through.<br>• `.` matches line breaks. `$` is strict: no trailing line break slips through.<br>• `SINGLE_LINE` gives the same answer as the client regex below for all 63,488 BMP characters (compared locally) and for about 11,000 of them on the server, alone and between letters.<br>• **`.length` counts UTF-16 units, exactly like JavaScript** (15 texts): a thumbs-up is 2, a joined family is 11, `é` is 1 or 2 as typed. 280 units pass, 281 don't. | Use `SINGLE_LINE` (107 B in a rule) and `TEXT()` from `lib/macros.mjs`.<br>The client can count with `text.length`.<br>`lobbySoftDay` does not need halving: escaped control characters never get in.<br>Text made only of certain invisible characters still passes, such as U+3164, U+2800, U+00AD and variation selectors. `displayText()` should show a message with nothing left in it as "(empty)".<br>Zero-width characters and direction isolates (U+2066-2069) also pass inside a text; `displayText()` strips them, as planned. |
| **A14** size | **YES** | `a14-size.test.ts`, 3 tests. Production limits, all modules, every recommended fix.<br>• **File: 107,125 B, 41% of 256 KiB.** Phase 0 is 29,292 B.<br>• **Largest expression: 6,706 B, 41% of 16 KiB** (`matches/$m/result/claim`).<br>• Next: `head` 5,913, `meta` 5,471, `mod/reports/$id` 5,405, `result/applied` 4,413, `ratings/$uid` 3,575, `result/void` 2,228, `result/dispute/$uid` 1,971, `chat/g/m/$slot` 1,703, `mm/r/$uid` 1,684 (all `.write`).<br>• It loads into the emulator in under 0.1 s. | Size is not a risk. The plan expected 95 to 100 KB.<br>Indentation is 13 KB of it, so there is more room if it is ever needed.<br>By area: `matches` 40 KB, `mod` 18 KB, the three chats 13 KB, `rk` 8 KB, everything else under 6 KB each. |
| **B1** verified email on an open connection | **YES** | `b1-verify-email.test.ts`, 3 tests, real users.<br>• A guest who is online links an email; another client opens the link.<br>• After `reload()` alone, `user.emailVerified` is true, but the token still says false and the inbox claim is **still refused**.<br>• After `getIdToken(true)`, the very next write was accepted (0.5 ms) on the same connection, which never reconnected. A username and a rating followed.<br>• The onDisconnect armed as a guest still fired.<br>• The fallback (go offline and online) works too, and is not needed. | `reload()` + `getIdToken(true)`, as planned.<br>**Decide "you can chat now" from the token's `email_verified` claim, not from `user.emailVerified`.** The second is true too early if only `reload()` ran, and stays false if only `getIdToken(true)` ran. |
| **B2** onDisconnect across a change of user | **It neither fires nor is dropped. It fires when the connection drops, as whoever is signed in then.** | `b2-auth-switch.test.ts`, 3 tests, real users, 4 sequences. Armed as guest G, then:<br>• dropped: fired as G.<br>• signed in as A: nothing fired, same connection. Dropped: fired **as A**.<br>• signed out: nothing fired. Dropped: fired **as nobody**.<br>• So after any change of user, G's presence row stays "online" for good. Only G may write it.<br>• With `presence.stop()` before the change, or `goOffline()` before it, G's row ends offline. | Keep PLAN §3.8's order: clean up, then sign in or out. Afterwards it is too late. This holds for every onDisconnect, the queue entry included.<br>**Not tested:** a second tab. Tabs of one browser share the sign-in, so the other tab's connection changes user without its own cleanup. The tab guard should cover it. |
| **B3** where Auth users land | **YES** | `b3-auth-project.test.ts`, 1 test. An app with `projectId: demo-scape-p1-spike` gets tokens with `aud: demo-scape`. A lookup by exact email in `demo-scape` finds the user; in the app's own project it finds nothing, and a delete there fails. Deleting by uid in `demo-scape` removes that one only. | Clean up in project `demo-scape`: look up by email, delete by uid. Guests have no email, so a test must remember their uid. |
| **B4** the `chatRead` switch | **It cuts running listeners too, at once, but without telling them** | `b4-live-reads.test.ts`, 6 tests.<br>• After the flip no message arrives and **no error either**. New reads are refused. `accounts` cuts guests only.<br>• A cut listener stays dead when the flag returns, even if nothing was said in between. A second listener on the same query shares the dead one, and `get()` on that client answers from its old copy.<br>• Stopping every listener of the query and starting again works. So does a reconnect.<br>• A rules upload that closes the read, and a sign-out, cut the same way.<br>• A token refresh, a guest linking an account, the same rules again and another flag do **not** cut.<br>• Why it is silent (found by p1-social-contract, confirmed here): the server does announce the cut, but it describes the query with two extra default fields, `sin` and `ein`. The SDK asked for `{"i":"s","l":50,"vf":"r"}` and doesn't recognise the answer. A listener on a plain path, without a query, does get the error. | On the emulator the switch alone is a hard cut; no rules deploy is needed.<br>**The chat panel must watch `config/flags/chatRead` itself** (everyone may read it): stop the listener on every change, start it again when reading is allowed (tested). It can't wait for an error.<br>The same goes for every list that is read by a query under a rule that can change, such as the staff lists.<br>**Production may differ:** whether its server adds the same two fields is unknown. Handle both, and check it at launch. |

## The lock deletes (A2, `a2-locks.test.ts`, 8 tests)

Applies and disputes also clear `rk/pend/{a}`, `rk/pend/{b}` and `active/{me}`. With the rules as planned, **one lock that is already gone refuses the whole update**. A player can't read the opponent's lock, so it can't avoid this. The dispute carries the same deletes and has a 3-minute deadline, so there it could cost a player the right to dispute.

**Recommended:** add one branch, last, to the `.write` of `rk/pend/$uid` and `active/$uid` (about 60 B each):

`auth != null && !data.exists() && !newData.exists()`

- With it, applies and disputes land with any of the three locks gone, or all of them.
- **It grants nothing else.** 540 writes (6 writers, 5 lock states, 9 kinds of write, both locks) were tried on both rule sets. Only 20 answers changed, and every one is a delete of an absent lock by someone signed in.
- A lock that names a newer match still can't be deleted: not inside an apply or dispute, and not alone.
- An `onDisconnect` delete armed while the lock is absent is checked again when it fires, and can't remove a real lock.
- One side effect: a signed-in player can learn whether someone has a lock, because a refused delete means there is one. Presence already shows "in a match", so this seems harmless.

**The builders still need this rule,** because a lock that names a newer match refuses the whole update:

| Lock | First dispute, or an apply with no dispute | Second dispute, or an apply after a ruling |
|---|---|---|
| `rk/pend/{opponent}` | Delete it. The rules let nobody clear it before the apply or a dispute, so it can't name a newer match. | Leave it out. The first dispute cleared it and a newer match may hold it. |
| `rk/pend/{me}` | Delete it. | Delete it only if it was just read and names this match. |
| `active/{me}` | Delete it only if it was just read and names this match. After the claim the player may already be in a new casual match. | The same. |

Accepting a friend and blocking a player also delete rows that may not exist. Their rules in the plan don't ask for existing data, so both pass (tested).

## Ring slots can be written field by field (A10)

A child's `.validate` runs only when that child is written. A client that overwrites a ring slot as `…/k1/s`, `…/k1/t` and `…/k1/at` leaves the old `by`, `n` and `st` in place, and no rule looks at them. The plan and `drafts/social.md` check `by`, `n`, `at` and `st` only in those child rules.

**The fix, tested:** repeat those checks in the `.validate` of the row itself, which runs on every write below it.

| Row | Add to its own `.validate` |
|---|---|
| `chat/g/m/$slot` | `by === auth.uid`, `at === now`, `n ===` root `profiles/{auth.uid}/n`, and `!newData.hasChild('st') \|\| STAFF` |
| `mchat/{mid}/m/$slot` | `by === auth.uid`, `at === now`, and the whole "who may say this" check on `t` (an emote, or `POSTER && NOTMUTED && TEXT`), which moves up from the `t` child |
| `dm/{lo}/{hi}/m/$slot` | `by === auth.uid`, `at === now` |
| `chat/g/h` | `at === now` |
| `mchat/{mid}/h`, `dm/{lo}/{hi}/h` | `by === auth.uid`, `at === now` |

The plan's fallback (refuse an old `st`) stops the badge trick only. The stolen name still works with it (tested).

**Nothing else has this hole** (`sweep.test.ts`). It lists every row of the Phase 1 stubs and of the Phase 0 file that has checks only on its children. The others are either create-only, so every field must be new, or they belong to the player or to staff (presence, profile, rate, blocks, mutes, bans), where keeping an old value gains nothing. A rate stamp without its new time does not count as a stamp (tested).

**For the rules agents:** in a row that can be overwritten, check identity, time and permission on the row, never only on a child. p1-rules-base could make the generator refuse the pattern; `childOnlyChecks()` in `lib/sweep.mjs` finds it.

## Two small holes in the sketches (A12)

Both come from how the rules language works, so they are worth a check in every new module.

1. **A parent's `.write` covers its children.** The record `mod/disputes/{mid}_{uid}` is written by the player, and its child `rv` (the admin's review) has its own admin-only `.write`. But a player who writes a new record with an `rv` already inside is only asked the parent's rule. The forged review was accepted, and the admin's real one was then refused, because `rv` is written once.
   **Fix, tested:** `!newData.hasChild('rv')` in the record's `.write`. Reports already do this for `done`, and the queues for `claim`.
2. **An object with only optional fields takes a bare string.** `$other: false` says nothing about a value written in place of the object. `mod/disputes/…/x` and `prefs/{uid}` both took a 5,000-character string.
   **Fix, tested:** `.validate: newData.hasChildren()` on the node itself.

These are the only cases in the Phase 1 stubs, and Phase 0 has none (`sweep.test.ts`). Two more checks for the generator, `shapeless()` and `nestedWrites()` in `lib/sweep.mjs`: every writable object has a `.validate` with `hasChildren`, and every child with its own `.write` is excluded by name in the parent's.

## The one-line text regex (A13)

The rules regex parser is not JavaScript's. A class has to hold the **characters themselves**, written into the rules file as JSON escapes by the generator. Two kinds of character can't be the end of a range: line ends (U+2028, U+2029, `\n`, `\r` end the regex literal) and invisible format characters (such as U+200F, which the parser drops). The ends below avoid both.

| Class | Ranges |
|---|---|
| never allowed (`CTL_CLASS`) | U+0000-001F, U+007F-009F, U+2027-202F |
| not enough on its own (`BLANK_CLASS`) | U+0000-0020, U+007F-00A0, U+1680, U+2000-2010, U+2027-202F, U+205F-2070, U+3000, U+FEFE-FF00 |

`SINGLE_LINE = /^[^CTL]*[^BLANK][^CTL]*$/`

The client's version of the same regex, with ordinary JavaScript escapes:

```js
/^[^\u0000-\u001f\u007f-\u009f\u2027-\u202f]*[^\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u2010\u2027-\u202f\u205f-\u2070\u3000\ufefe-\uff00][^\u0000-\u001f\u007f-\u009f\u2027-\u202f]*$/
```

**Characters it loses.** The two ends of the U+2028-202E range can't be used anywhere in a line:
- U+2027, a hyphenation point. Almost nobody types it.
- **U+202F, the narrow no-break space.** Browsers put it in formatted times such as `3:45 PM`, so pasted text can hold it. The client turns it into a normal space before sending.

U+2010 and U+2070 are refused only when they are the whole message.

**Rules file.** The generator's `renderRules` should write every character from U+007F up as `\uXXXX`. `renderAscii()` in `lib/index.mjs` does it: the rules stay the same, and the committed file holds nothing invisible.

**If production's parser ever disagrees,** this form needs no regex and gave the same answers for line breaks and blank text: `!t.contains('\n') && !t.contains('\r') && !t.contains('\u2028') && !t.contains('\u2029') && t.replace(' ', '') !== ''`. Escapes do work in quoted strings. It lets other controls and no-break spaces through.

## What each agent should take from this

- **p1-contract:** FINAL v2 as planned (A1). Which lock deletes each builder carries: the table above (A2). `qa` and `qb` keep their format check (A3). Lists use `limitToLast` (A4). `increment(1)` for `rk/dz` (A12).
- **p1-social-contract:** the row checks are rules, not a habit of honest clients (A10). `TEXT_RE` is the client regex above, and U+202F becomes a space before sending (A13). The answer to B4.
- **p1-rules-base:** `EKEY`, `EMAIL_PLAIN` and the fold as planned (A5, A6). The presence name check on the `n` child only (A7). `renderRules` escapes non-ASCII (A13). Three generator checks, from A10 and A12.
- **p1-rules-ranked:** the no-op delete branch on `rk/pend/$uid` and `active/$uid` (A2). FINAL v2 (A1) and head v2 (A9) as planned. No dispute after a ruling (A12).
- **p1-rules-social:** the row checks on all three rings, before anything else (A10). `TEXT()` with `SINGLE_LINE` (A13). `hasChildren()` on `prefs/{uid}` (A12).
- **p1-disputes:** `!newData.hasChild('rv')` on the record and `hasChildren()` on `x` (A12).
- **p1-accounts:** claim the username first, write presence second (A7). The token's claim decides, not `user.emailVerified` (B1). Clean up before the user changes (B2). Better wording for a refused address (A5).
- **The chat panel:** watch `flags/chatRead` and restart the listener (B4). Show a message with nothing visible in it as "(empty)" (A13).
- **p1-reconnect:** what happens to a second tab when the first one signs in or out (B2).
- **Everyone who tests with real users:** look them up in `demo-scape` (B3).

## Check once in production

The emulator can't prove these. They belong in the launch smoke test:

1. The rules file with the A13 characters deploys, and a message with a line break is refused.
2. A verified account's token says `sign_in_provider: password` and `email_verified: true`, and the next write after `getIdToken(true)` uses it (B1).
3. Flipping `flags/chatRead` to `none` stops a running chat, with or without an error (B4).
4. An onDisconnect after a change of user (B2). The cleanup order is right either way.
5. The apply is accepted under the production rules (A2), and how long it takes from a real network.
6. An armed `onDisconnect().update({on: false, at})` on a lobby row that fires within the presence gap sets `on: false` (CONTRACT §4.1, since 18 Dec 2026). On the emulator only its `at` is dropped. If production refuses the whole write, arm `update({on: false})` without `at`: the rules accept that at any time.

## Where each case is tested now

Files under `test/rules/` unless a path is given. Cases that only asked for information, and experiments on rules other than the generated ones, are named as such.

| Spike suite | Now |
|---|---|
| `a1-finality` | `final-v2` (inside and after the window, server time, final at once, the ok, a dispute first, nothing reopens a final claim, no second dispute after a ruling); the ok with the apply in `apply` ("denied before the claim is final", "allowed at once after a forfeit or a concede"). The random walk is not repeated: "once final, no write by either player reopens it" tries every kind of write of both players. |
| `a2-apply` | `apply`: the worked example, every case, rows and fields, who may apply, once, the race, two matches in one update, the locks, after a ruling, missing `/config`, the window. The time of 40 applies was a measurement. |
| `a2-locks` | The delete of a lock that is gone: `apply` and `ranked-dispute` ("a lock that is gone"), `pairing` and `ranked-pair` (anybody signed in may delete one, which sets nothing; a lock is set and cleared only as the contract says); accepting a friend and blocking a stranger in `social-friends`; armed for a disconnect and checked again when it fires: `cross-spike`. That a refusal tells a stranger that a lock exists is information. |
| `a3-config-lookup` | `ranked-pair` ("both ends of all 33 rows", "a row key that is none, and a table that is missing or damaged"). The rules without the key's format check were an experiment. |
| `a4-limit-to-last` | `social-reads` (the newest rows, the page before them, the index, every other query refused), `default-deny` ("lists: only by their own query"), `presence`, `leaderboard`; live windows through the clients in `test/net/chat.emulator.test.ts`; an `.indexOn` for every query in `generator`. Paging through equal values by key is information: no client pages that way. |
| `a5-email-key` | `accounts` (the inbox: verified only, every spelling of an address, addresses that are no plain key, private), `ranked-pair` (a Gmail account), the key macro against `emailKey()` in `generator`; real tokens in `test/net/account.emulator.test.ts`. |
| `a6-replace-fold` | `accounts` (a name taken in any spelling, a guest's, a reserved one, a second one, a bad one), the fold macro against `usernameKey()` in `generator`, its size in "stays under the size caps". |
| `a7-presence-name` | `presence` (the name rules, arming and firing, offline fragments, a name taken away, the client's way to another name); linking and a removed profile in `test/net/account.emulator.test.ts`. The check on the row instead of the child was an experiment. |
| `a8-expressions` | Ring slots in `social-rings` and the slot macro in `generator`; the `g` and `k` keys in `social-modlog` and `social-rings`; equality of booleans and negation in `apply` (the history's `w`, the changes of both seats) and `ranked-pair` (placement); the season in `leaderboard`; `$lo < $hi` in `social-dm`. |
| `a9-head-v2` | `head-v2` (the start marker, the counters, the window, both timeouts, the budget, the race) and `moves` (`claimAbandon`). |
| `a10-rings-mod` | `social-rings` (every attack, the badge, the stamps, the newest message), `social-modlog` (a deletion with its exact entry), `social-reports` (closing a report after its message is gone); the row checks in `generator`. The plan's fallback and the check in the report's `.validate` were experiments. |
| `a11-wallet` | `wallet`; missing `/config` and the rows of a third player in `apply`; a meta damaged by hand in `cross-spike`. |
| `a12-dispute-records` | `disputes` (records, diagnostics, reviews, reads), `ranked-dispute` (both disputes, the counts), `final-v2` (no dispute after a ruling); a forged review also in `cross-journey`. |
| `a13-text` | `social-text` (every UTF-16 unit, the edges of every range, several lines, the length in UTF-16 units); no backslash in a rule's regex in `generator` and `test/contract/social-contract.test.ts`. What a half emoji does was information. |
| `a14-size` | `generator` ("stays under the size caps", "writes plain ASCII that says the same") and `npm run rules:check`. |
| `b1-verify-email` | `test/net/account.emulator.test.ts` ("opening the link verifies the email, and the account takes its inbox"). The two other ways were information. |
| `b2-auth-switch` | `test/net/account.emulator.test.ts` (signing in and out take the player offline first; "what a player armed on the server fires as that player"). |
| `b3-auth-project` | Information about the Auth emulator, which the test helpers rely on: they delete their users by uid. |
| `b4-live-reads` | `social-reads` ("changing it cuts the listeners that are already running, at once"), `test/net/chat.emulator.test.ts` (the switch while three people read), `test/net/mod.emulator.test.ts` (a role taken away while a list is open). Why the cut is silent, and what does not cut, were information. |
| `sweep` | `generator` (the row, nested and bare checks, on every build). |
