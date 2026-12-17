# Phase 1 rules spike: verdict (Thu 17 Dec 2026)

**Gate items A1-A7: yes to all seven.** No fallback is needed for any of them. **A8, A9, A11, A12 and A14: yes.**

**A13 is partly "no":** the one-line text regex of `drafts/social.md` §3 (S3) and the plan's own fallback for it (`/^.*\S.*$/`) are both rejected by the rules compiler. A replacement that works is below.

**A10 is partly "no", and it is a security hole in the planned chat rules:** a hostile client can put its own words under another player's name, in the lobby, in a match and in DMs, and then report that player with evidence the rules accept. The plan's fallback covers only the staff badge. A fix that works is below ("Ring slots can be written field by field").

**Other rule changes recommended:**
- A2, p1-rules-ranked: let anyone signed in delete a lock that is already gone. Without it, one missing lock refuses a whole apply or a whole dispute.
- A12, p1-disputes and p1-rules-social: two small holes in the sketches. A player can forge the admin's review of its own dispute, and two nodes take a string of any length.

All the changes together are one option set, `FIXED` in `lib/index.mjs`. They add 983 B to the file.

B1-B4 are still being run. This file is updated and committed after each group.

## How it was run

- **Suite:** Scape's own emulators, project `demo-scape`: Auth 127.0.0.1:9199, database 127.0.0.1:9100 (hub 4410). firebase-tools 15.38.0, **database emulator v4.11.2**. firebase JS SDK 13.4.0, vitest 5.1.2, Node 24.14.0. Every answer here comes from this suite.
- **Command** (from `bot-demo/`; the suites skip when the two FIREBASE variables are unset):
  `env FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 VITE_FB_DATABASE_PORT=9100 VITE_FB_AUTH_PORT=9199 nice -n 19 npx vitest run test/spike-p1 --maxWorkers=1 --reporter=verbose`
- **Rules under test:** `tools/rules/spike-p1/lib/*.mjs`, the plan's sketches written with Phase 0's `tools/rules/lib/expr.mjs`. `buildP1()` joins all Phase 1 modules to the unchanged Phase 0 ones, so nearly every check runs against the whole tree. They are spike code: the rules agents write their own.
- **Time:** the test limits (dispute window 2,000 ms, turn 3,000 ms, turn window 9,000 ms). Deadlines are real sleeps; client clocks in deny cases are off by 1,000 ms either way.
- **Tokens:** A5 and A7 use real Auth-emulator users (a password account and a linked guest). The other checks use synthetic tokens with `sign_in_provider` set to `password` or `anonymous`.
- **Not covered:** production. The emulator probably shares production's rules code, but nothing here proves it.

## Answers

| Item | Answer | Evidence | What it means for the design |
|---|---|---|---|
| **A1** finality never goes back | **YES** | `a1-finality.test.ts`, 12 tests.<br>• Control, Phase 0 rules: the loser's dispute is refused, then **accepted after one presence write** (review finding P2 reproduced).<br>• v2 rules: refused after the window, and still refused after presence goes on, off and on again. Inside the window it is allowed whatever presence says (5 variants).<br>• Server time: accepted 1,500 ms after `claim.at`, refused 2,111 ms after it (window 2,000).<br>• 18 kinds of hostile write by each player: none reopens a final result.<br>• Random walk, 8 matches and 240 writes across the window edge: FINAL went false to true 4 times, **true to false 0 times**.<br>• `ok` + apply land in one update; refused with a forged `ok`, the claimer's own `ok`, or `ok` + dispute. | Use FINAL v2 of PLAN §3.3 as written: `finalV2()` in `lib/matches2.mjs` (no presence, no head). No write-once `result/final` marker is needed.<br>`abandon`, `noreveal`, `noancient` and `concede` are final at once, so nobody can dispute them. `game` and `afk` wait for the window or for `ok`. |
| **A2** the 15-path apply | **YES** | `a2-apply.test.ts`, 20 tests.<br>• The plan's worked example lands with the exact rows (1250 to 1231, 1180 to 1199), plus 10 other combinations.<br>• **230 applies with one thing wrong** (151 wrong values, 57 missing fields, 11 extra fields, 11 missing paths): all refused with `PERMISSION_DENIED: Permission denied`, and the database did not change by one byte.<br>• Both players applying at once, 10 times: exactly one lands each time.<br>• Time per apply under the full rules: median 6.2 ms, p95 6.8, max 7.2 (n = 40). The same paths with open rules: median 1.1 ms. Limit in the plan: 200 ms.<br>• Payload 1,168 B.<br>• Missing `config` values refuse it cleanly. | Keep the one-update apply and SP inside it.<br>The optional lock deletes need care: see "The lock deletes" below. |
| **A3** config lookup by written key | **YES** | `a3-config-lookup.test.ts`, 4 tests.<br>• 66 pairings at both ends of all 33 rows pass; 260 wrong rows or gains are refused.<br>• A missing row, a row without `lo`, `hi` or `g`, a text bound, no table at all and 19 malformed keys are refused, and the right key passes straight after each. | Keep the table in `config/elo/rows`. Keep `qa.matches(/^r[0-9]{2}$/)` **in front of** the lookups: without it an odd key is still only refused, but a key with a slash walks to another node. |
| **A4** `limitToLast` query rules | **YES, all 8 shapes** | `a4-limit-to-last.test.ts`, 34 tests.<br>• `lb` by `r` (100), `history` by `at` (50), `chat/g/m` and `dm/…/m` by `s` (50, the DM under wildcard parents), `freq` by `at` (50), reports (100), `mod/log` (200), `mod/disputes` (100).<br>• Each: `get()`, live `onValue`, child events, `endAt` and `endBefore` paging without gaps or repeats, and ties.<br>• Refused each time: no limit, limit + 1, `limitToFirst`, another order, the plain node, a stranger, nobody signed in. | No negated sort keys.<br>Rule shape: `query.orderByChild === 'at' && query.limitToLast !== null && query.limitToLast <= N`. Results arrive in ascending order, so the UI reverses them.<br>Every queried node needs its `.indexOn`: without it `get()` fails with `Index not defined, add ".indexOn": "at", for path "/x", to the rules`, while a live listener only warns and downloads the whole node. |
| **A5** the email in the token | **YES** | `a5-email-key.test.ts`, 15 tests, 3 of them on **real tokens** (a password user, a linked guest, two spellings of one inbox).<br>• `toLowerCase`, `replace`, `endsWith`, `beginsWith`, `matches` and `.length` work on `auth.token.email` and give the same key as the client's `emailKey()`.<br>• `Spike-….Dotted@test.invalid` arrives lowercased in the token and claims `spike-…,dotted@test,invalid`.<br>• Gmail: dots, capitals and `googlemail.com` all meet at one key; a second account is refused.<br>• Refused cleanly: before verification, a guest, provider `custom`, `+` addresses, and 10 addresses that are not valid keys (`#`, `$`, `/`, `[`, `'`, `ü`, no `@`, empty, 800 characters). | Keep the inbox rule (D4).<br>The Gmail branch ran on real tokens only with `test.invalid` standing in for `gmail.com`; the real Gmail domains ran on synthetic tokens. It is the same expression with another literal.<br>`EMAIL_PLAIN` (PLAN §4.3) also refuses `'` and non-ASCII letters, so the planned message "it has a '+', or another Scape account uses it" is wrong for an address like `o'hara@x.org`. Say "has a character we can't use". |
| **A6** `replace()` and the fold | **YES** | `a6-replace-fold.test.ts`, 12 tests.<br>• `replace()` replaces **every** occurrence, left to right, without overlaps, and takes both arguments as plain text (no regex, no `$1`).<br>• The whole fold gives the same key as the client for 16 names, through the real claim update. | One `.replace()` per pair, no repetition. The fold costs 119 B each time it is used. |
| **A7** the presence name | **YES** | `a7-presence-name.test.ts`, 6 tests, real users.<br>• Armed before the first online write (the order in `presence.ts`), fired by a dropped connection: `on: false`, name and status kept.<br>• The same when the profile is deleted between arming and firing, when the connection drops before the first online write, and when a guest links and picks a username while the handler is armed.<br>• A guest, another account and an account without a username can't take the name, in any spelling.<br>• Control: with the check on the **row** instead of the `n` child, the fired update is refused and the player stays "online" for good. | Keep the check on `presence/{uid}/n` only, never on the row.<br>The name is compared with the profile as it was **before** the write, so claim the username first and write presence after it; both in one update are refused.<br>After a profile is deleted, writing the full row with the old name is refused: the client must fall back to its Guest name. |
| **A8** expression forms | **YES, all of them** | `a8-expressions.test.ts`, 11 tests.<br>• `'k' + (s % R)` for **every** `s` from 1 to 1,200 and rings of 500, 100, 32, 8 and 4: one slot each, `k0` at every multiple, never `k1.0`. Every neighbouring or differently written slot is refused.<br>• Also right for large `s`, up to 9,007,199,254,740,991, and `'g' + s` (the delete log key) stays plain digits that far.<br>• `newData.val() === (x === $uid)`, `-x` and `0 - x` (missing or text `x` refuses), ternaries that return a path fragment on both trees, `$s === root…val()`.<br>• String `<` between `$` variables or data: 256 pairs, all as in JavaScript. | Use the forms as the plan writes them. The head does not need to carry the slot index.<br>A missing winner or season compares as "not equal" and does not crash the rule.<br>`$lo < $hi` is available, so `dm/{lo}/{hi}` could enforce its order in the rules. The plan does not need it. |
| **A9** head v2 | **YES** | `a9-head-v2.test.ts`, 8 tests, real waits.<br>• Start marker: only `na: 0, nb: 0, ws: now`; a v1 head is refused.<br>• Moves: 11 wrong counters or windows while the turn stays, and 4 when it changes hands, are all refused.<br>• `claimTimeout` branch 1: refused before 3,000 ms, accepted after.<br>• Branch 2: a staller acted 7 times, each inside the 3 s deadline. The opponent's claim was refused at 5, 1,527, 3,042, 4,559, 6,071 and 7,585 ms and **accepted at 9,065 ms** (`windowMs` 9,000). Each further timeout is immediate until the turn changes hands.<br>• Budget: action 29 passes, 30 is refused. `concede`, `claimTimeout` and `claimAbandon` work past it.<br>• Two tabs sending the same seq: one lands, 10 of 10, counters exact. | Use PLAN §3.7 as written: `headRules()` in `lib/matches2.mjs`.<br>The client must send the **old** `ws` while `toAct` stays the same, and a server timestamp when it changes; either mistake refuses the move. |
| **A10** rings and staff actions | **PARTLY: three parts yes, one no**<br>Staff delete pair: yes.<br>Closing a report later: yes.<br>The newest message can't be changed: yes.<br>**Overwriting a slot leaves nothing old behind: NO.** The plan's fallback is not enough; the fix below works. | `a10-rings-mod.test.ts`, 24 tests.<br>• Delete pair: a delete lands only with its exact `mod/log/g{s}` entry. 18 wrong attempts are refused (delete alone, log alone, other text, author, sequence, slot, key, clock or act, one log for two messages, a replacement text, the author, a guest).<br>• Report: staff close it after the quoted message was overwritten; only once. Control: with the evidence in `.validate` instead of `.write`, closing it is refused.<br>• Newest message: 9 ways to edit, remove or skip it are refused.<br>• **Field by field, with the rules as planned, all of these were accepted:** Eve's text under Vic's `by` and `n`; a text with the old staff badge; forged messages in a match and in DMs, each followed by an accepted report against Vic; a lobby post that keeps the head's old `at` and so skips the global gap; a guest and a muted player "typing" by keeping an old text.<br>• With the row checks, all of them are refused, and normal posts pass, written whole or field by field. | Put the checks on the **row**, see below. Cost: 742 B.<br>Keep the report's evidence in `.write`, and the delete log as planned. |
| **A11** wallet arithmetic | **YES** | `a11-wallet.test.ts`, 6 tests.<br>• Two players without a wallet get exactly 40 SP (win + first win of the day) and 10 SP. 23 other amounts, days and shapes are refused.<br>• `config/sp` missing, incomplete or not numbers (8 forms): refused, no crash, and the next apply lands.<br>• The player ids from the root meta work inside new-tree paths; a meta without one of them refuses cleanly.<br>• A damaged wallet row refuses the apply until it is repaired.<br>• Nobody can write a wallet outside an apply, admins included. | No need to seed wallets when a rating is created. Use `data.exists() ? old : 0` as planned.<br>If a wallet row is ever damaged by hand, both players' apply waits until it is fixed. |
| **A12** dispute records | **YES to the question. Two holes found next to it.** | `a12-dispute-records.test.ts`, 8 tests.<br>• Ranked: the record sees the dispute of the same update. Each of the 6 paths is refused without the others. 9 wrong records are refused.<br>• Casual: the dispute passes alone for guests and accounts, with all 7 reasons. The record passes in the same update or later, never before, and needs an account and a fresh `disp` stamp.<br>• The opponent's `rk/dz` count can't be read, so a real client can't write "old + 1". `increment(1)` works: the rules see the result, and `increment(2)` is refused.<br>• Holes: see "Two small holes" below. | The contract agent's builder already uses `increment(1)`; this confirms it.<br>After a ruling, even one that was applied, the other player can still add a dispute. No rating, SP or count changes, but the match comes back into the admin list. Add `!root…/result/ruling.exists()` to the dispute rule (60 B, tested). |
| **A13** message text | **PARTLY: the planned regex and its fallback don't compile. The replacement works.** | `a13-text.test.ts`, 7 tests.<br>• `\s` and `\S` in a rule regex: `Illegal regular expression, 'whitespacechar' not found`.<br>• **The trap:** `\n`, `\x1f` and `\u0000` in a rule regex compile but mean plain letters. `[^\n]` refuses the letter n. `[^\u0000-\u001f]` refuses every character from `0` to `u`, so nearly all text, and lets line breaks through.<br>• `.` matches line breaks. `$` is strict: no trailing line break slips through.<br>• `SINGLE_LINE` gives the same answer as the client regex below for all 63,488 BMP characters (compared locally) and for about 11,000 of them on the server, alone and between letters.<br>• **`.length` counts UTF-16 units, exactly like JavaScript** (15 texts): a thumbs-up is 2, a joined family is 11, `é` is 1 or 2 as typed. 280 units pass, 281 don't. | Use `SINGLE_LINE` (107 B in a rule) and `TEXT()` from `lib/macros.mjs`.<br>The client can count with `text.length`.<br>`lobbySoftDay` does not need halving: escaped control characters never get in.<br>Text made only of certain invisible characters still passes, such as U+3164, U+2800, U+00AD and variation selectors. `displayText()` should show a message with nothing left in it as "(empty)". |

| **A14** size | **YES** | `a14-size.test.ts`, 3 tests. Production limits, all modules, every recommended fix.<br>• **File: 107,125 B, 41% of 256 KiB.** Phase 0 is 29,292 B.<br>• **Largest expression: 6,706 B, 41% of 16 KiB** (`matches/$m/result/claim`).<br>• Next: `head` 5,913, `meta` 5,471, `mod/reports/$id` 5,405, `result/applied` 4,413, `ratings/$uid` 3,575, `result/void` 2,228, `result/dispute/$uid` 1,971, `chat/g/m/$slot` 1,703, `mm/r/$uid` 1,684 (all `.write`).<br>• It loads into the emulator in 89 ms. | Size is not a risk. The plan expected 95 to 100 KB.<br>Indentation is 13 KB of it, so there is more room if it is ever needed.<br>By area: `matches` 40 KB, `mod` 18 KB, the three chats 13 KB, `rk` 8 KB, everything else under 6 KB each. |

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

**Nothing else has this hole.** I listed every row of the Phase 1 stubs and of the Phase 0 file whose checks sit only on its children. The others are either create-only, so every field must be new, or they belong to the player or to staff (presence, profile, rate, blocks, mutes, bans), where keeping an old value gains nothing. A rate stamp without its new time does not count as a stamp (tested).

**For the rules agents:** in a row that can be overwritten, check identity, time and permission on the row, never only on a child. p1-rules-base could make the generator refuse the pattern: a row whose `.write` does not need `!data.exists()`, with a child `.validate` that mentions `auth.uid`, `now`, `root.` or `parent()`, and no mention of that child in the row's own rules.

## Two small holes in the sketches (A12)

Both come from how the rules language works, so they are worth a check in every new module.

1. **A parent's `.write` covers its children.** The record `mod/disputes/{mid}_{uid}` is written by the player, and its child `rv` (the admin's review) has its own admin-only `.write`. But a player who writes a new record with an `rv` already inside is only asked the parent's rule. The forged review was accepted, and the admin's real one was then refused, because `rv` is written once.
   **Fix, tested:** `!newData.hasChild('rv')` in the record's `.write`. Reports already do this for `done`, and the queues for `claim`.
2. **An object with only optional fields takes a bare string.** `$other: false` says nothing about a value written in place of the object. `mod/disputes/…/x` and `prefs/{uid}` both took a 5,000-character string.
   **Fix, tested:** `.validate: newData.hasChildren()` on the node itself.

I listed every row of the Phase 1 stubs and the Phase 0 file for both patterns: these are the only cases, and Phase 0 has none. Two more checks p1-rules-base could build into the generator: every writable object has a `.validate` with `hasChildren`; and every child with its own `.write` is excluded by name in the parent's.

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

- **p1-rules-ranked:** the no-op delete branch on `rk/pend/$uid` and `active/$uid` (A2). FINAL v2 (A1) and head v2 (A9) as planned.
- **p1-contract:** FINAL v2 as planned. Which lock deletes each builder carries: the table above (A2). `qa` and `qb` keep their format check (A3). Lists use `limitToLast` (A4).
- **p1-rules-social:** the row checks on all three rings (A10), before anything else. `TEXT()` with `SINGLE_LINE` (A13). `hasChildren()` on `prefs/{uid}` (A12).
- **p1-disputes:** `!newData.hasChild('rv')` on the record, `hasChildren()` on `x`, and no dispute after a ruling (A12; the last one is in p1-rules-ranked's file).
- **p1-social-contract:** SOCIAL.md must not say that nothing of an old message survives in a slot: that holds only because of the row checks, so list them as rules (A10). `limitToLast(50)` windows (A4). `TEXT_RE` is the client regex above, and U+202F becomes a space before sending (A13).
- **p1-rules-base:** `EKEY`, `EMAIL_PLAIN` and the fold as planned (A5, A6). The presence name check on the `n` child only (A7). `renderRules` escapes non-ASCII (A13).
- **p1-accounts:** claim the username first, write presence second (A7). Better wording for a refused address (A5).
