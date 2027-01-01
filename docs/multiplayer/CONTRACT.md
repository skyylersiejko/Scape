# Scape online play: the contract

Protocol version 11. Version 1 is of Thu 3 Dec 2026 (the `contract` agent, Phase 0), version 2 of Thu 17 Dec 2026 (`p1-contract`, Phase 1), version 3 of Sun 20 Dec 2026, versions 4 and 5 of Mon 21 Dec 2026, version 6 of Wed 23 Dec 2026, version 7 of Thu 24 Dec 2026, version 8 of Sat 26 Dec 2026, version 9 of Sun 27 Dec 2026, version 10 of Tue 29 Dec 2026, version 11 of Fri 1 Jan 2027. §14 lists what changed.

| | |
|---|---|
| Code | `willow/src/net/contract.ts` (paths, keys, shapes, limits, update builders), `willow/src/net/elo.ts` (the Elo table, a pairing's stakes), `willow/src/game/actions/parse.ts` (action validation and encoding), `willow/tools/config/` (the values of `/config`) |
| Chat, friends, moderation | `docs/multiplayer/SOCIAL.md` and `willow/src/net/social-contract.ts`: rate stamps, the three chats, friends, blocks, reports, mutes, ranked bans and the moderation log |
| Tests | `willow/test/contract/` (the doc-sync test keeps the six machine-readable tables below equal to the code) |
| Rules evidence | The two rules spikes, run on the RTDB emulator: `willow/tools/rules/spike/VERDICT.md` (Phase 0: GO, every check passed) and `willow/tools/rules/spike-p1/VERDICT-P1.md` (Phase 1) |
| Rules | `database.rules.json`, generated from `contract.ts` by `willow/tools/rules/`, tested in `willow/test/rules/`. What each rule must do stands in §4 here and in §4 of `SOCIAL.md`; the README (`willow/tools/rules/README.md`) says how the file is built, checked and tested. |
| State of version 11 | `contract.ts`, `elo.ts` and `tools/config` have all of it. All of its rules are in use and tested: the head (§4.7), accounts (§4.11), ranked play (§4.12), disputes and rulings (§4.13), chat, friends and moderation (`SOCIAL.md`). The engine, the replay and both clients keep the clocks (§6.8). The clients of accounts, chat, friends, ranked play (queue, pairing, apply, ok, disputes, the pending lock), moderation and the admins' desk for disputes and rulings (`src/admin/disputes`, `src/net/disputes.ts`) are built. |
| Precedence | This document wins over the plans and research drafts it came from. Change it together with the code, and bump `PROTOCOL_VERSION` for anything incompatible (§11). |

Two players open Scape, enter an online lobby, press **Play Online** or **Play Ranked**, are paired, and play a complete match, with reloads, disconnects and timeouts handled. It runs on the free Spark plan: Realtime Database (RTDB) and Firebase Auth (anonymous guests; email and password), no Cloud Functions. Clients are trusted to run the same engine; the security rules enforce everything they can. **Play vs Willow** is local and does not touch anything in this document.

## 1. Scope and principles

- **1v1, casual or ranked.** Both are the same match. A casual game leaves nothing behind but its match; a ranked game changes both ratings, exactly once (§6.12).
- **Players are guests or accounts.** A guest is an anonymous user named `Guest-NNNN` and plays casual games. An account has an email, a password and a unique username (§4.11); ranked also needs the email verified. A guest who creates an account keeps its uid.
- **A match is an action log, not a stored state.** The database holds the match meta, the commits and reveals that make the seed, two Ancient picks, a write-once action log, a `head` pointer, match presence and the result. Every client replays genesis plus the log with the same deterministic engine.
- **One class of writer per node.** Everything not listed here is denied. Deletes are denied unless listed: `.validate` does not run on a deleted node, so any node whose existence matters forbids deletes in `.write`.
- **Server time.** Every `at` is written with `serverTimestamp()` and must equal `now`.
- **The rules enforce** identity, consent, order, turn ownership and every deadline but the turn clock's. **Peers enforce** game legality and the turn clock (§6.8) by replaying each other's moves (§6.6).
- **No legacy names.** None of the top-level names (`TOP_LEVEL_NAMES`, §3) is a legacy Scape name (`users`, `challenges`, `gameRooms`, `chats`, `friendRequests`, `tournaments`, `globalChat`, `announcements`, `matchmakingQueue`).

### Rules-language facts this contract relies on (all verified on the emulator)

1. **One update, one merged tree.** In a multi-path `update()`, every path's rule (`.write` and `.validate`) sees the merged post-write tree through `newData` walked up to the root (called **NR** below): other paths' new values, their deletes and their resolved `serverTimestamp()` values. `root` is the pre-write tree. One failing path rejects the whole update and nothing is written. Two clients racing for one write-once slot: exactly one wins.
2. **Server time.** A `serverTimestamp()` value satisfies `newData.val() === now`. Every placeholder in one update resolves to the same `now`, so `actions/{key}/at === head/at` holds for a move.
3. **onDisconnect.** An `onDisconnect` write resolves `serverTimestamp()` when it fires, so `at === now` holds then. Its rules are checked when it is set **and again when it fires**; if they fail at fire time the server **drops the write silently**. It fires as whoever is signed in on that connection by then, not as the user who armed it. A silent network drop (no socket close) is noticed by the server only after a delay, so the abandon window (`abandonMs`, 90 s) starts late and must also cover that delay.
4. **Null is an error.** `=== null` and `!== 'x'` evaluate normally, but `<`, `<=`, `-`, `+ 1` and `+ ''` on a missing value are errors, and an error in any evaluated branch denies the whole rule, `||` included. Every rule below that reads possibly-missing data **guards it with `exists()` (or a type check) first, inside its own branch**; such branches go after granting branches that cannot error. Missing data therefore fails closed.
5. **Keys.** Integer keys pass the rules but come back from `val()`, REST and range reads as arrays with holes. The action log therefore uses `s` + 6 zero-padded digits (`actionKey(n)`, e.g. `s000007`); the rule builds the same key with a ternary (`KEY(n)`, §4.8). These keys never coerce to arrays and sort in seq order.
6. **Regexes.** `.matches()` works on values and `$` variables, including `{n,m}` quantifiers, `\d` and the `/i` flag. `\s` and `\S` don't compile, and an escape such as `\n` or `\u0000` means the plain letters; the formats of §2 use neither.
7. **Query rules.** `query.orderByChild`, `query.equalTo`, `query.limitToFirst` and `query.limitToLast` rules work with the v13 SDK for `get()` and live listeners (and for REST). A missing limit is denied. `limitToLast` returns its rows in ascending order. Every queried node needs its `.indexOn`: without it `get()` fails, and a live listener downloads the whole node.
8. **Auth tokens.** Guests have `auth.token.firebase.sign_in_provider === 'anonymous'` and **no** `email_verified` claim; write `auth.token.email_verified === true`, never `!== false`. Upgrading with `linkWithCredential` keeps the uid and the provider becomes `'password'` at once.
9. **Parents validate.** An ancestor that still exists after a write is validated, so deleting one field of a node whose `.validate` needs it is denied.
10. **A delete is a write, also where nothing is.** `null` on a path runs that path's `.write` even when the path is empty. A rule that needs `data.exists()` then refuses it, and with it the whole update. Delete only what must be there (§6.12).
11. **Server-side increments.** `increment(1)` is resolved before the rules run: `newData` holds the sum, or 1 where nothing was. So a player can add to a count it may not read, under a rule that demands `data.val() + 1`.
12. **Strings.** `replace(a, b)` replaces every occurrence, left to right, and takes both as plain text. `toLowerCase()`, `endsWith()`, `beginsWith()` and `matches()` work on `auth.token.email`.
13. **Lookups by written keys.** `root.child('config/elo/rows/' + key + '/lo')` works with a `key` from `newData`, and a missing row denies. Check the key's format first: a key with a slash walks to another node.
14. **A child's `.validate` runs only when that child is written.** A row that may be written over can therefore be changed field by field, with the earlier writer's other fields left in place: somebody else's name above a new text, or an old time. So check who, when and whether on the row itself, whose `.validate` runs at every write below it, and never only on a child. Everything §4 demands of a row is meant that way.
15. **A parent's `.write` covers its children, and a node need not be an object.** Whoever may write a new row may bring along any child the row can have, also one with its own writers. So the row's rule refuses such a child by name: `claim` in a queue entry, `rv` in a dispute record. And `$other: false` says nothing about a bare string in place of the object: demand `hasChildren()` of every row, also where all its fields are optional.
16. **A node can carry a priority beside its value,** a number or a text of any length. `val()`, `hasChildren()` and `$other` don't show it, and everybody who reads the node downloads it. Scape uses none: the generator (`tools/rules/lib/rules.mjs`) refuses one on every node that a client may write, so no rule has to mention it. The condition is `newData.getPriority() === root.getPriority()`, because nobody writes at the root.

Both spikes ran on the emulator only; production behaviour is an open risk (§12).

## 2. Identifiers and formats

| What | Format | Where it is checked |
|---|---|---|
| uid | Firebase Auth uid: 1–128 ASCII letters or digits (`UID_RE`). Test uids such as `p1` fit. | path builders; targets in `parseAction` |
| mid (match id) | An RTDB push id, `push(ref(db, 'matches')).key`: exactly 20 characters of `[-0-9A-Za-z_]` (`MATCH_ID_RE`). | path builders; rules on `matches/$mid` |
| seq | Integer. `0` is the start marker; moves are `1 … maxSeq` (at most `ACTION_KEY_MAX_SEQ`, 999999). | rules on `head` and `actions` |
| Action key | `actionKey(n)` = `s` + the seq as 6 zero-padded digits (`ACTION_KEY_RE`); `parseActionKey(key)` reads it back. Build every log key with these. | path builders; rules on `actions/$key` |
| Card instance id | `c<n>`, 1–6 digits (`CARD_ID_RE`), made by the deterministic engine. Two other forms are also accepted in actions, though no game makes them: `ci_<uuid>` and `ci_<ms>_<base36>` (`LEGACY_CARD_ID_RE`). | `parseAction` |
| Target | `'opponent'`, a uid, or a card id. The local game's own uids (`willow_opponent`, `guest_<ms>`) are not valid targets: use `'opponent'`. | `parseAction` |
| Ancient id | One of `ANCIENT_IDS` (the vocabulary table). | `parseAction`; rules on `setup/anc` |
| Digest | 1–16 characters of `[0-9a-z]` (`DIGEST_RE`); 64-bit FNV-1a as 16 hex characters fits. | rules on `head/h` and `actions/{key}/h` |
| Secret, commit hash | 32 bytes as 64 lowercase hex characters (`HEX64_RE`). The game seed derived from them (§6.4) is 16 bytes and is never stored. | rules on `setup/c` and `setup/r` |
| Guest name | `Guest-` and 1–6 digits (`GUEST_NAME_RE`). | rules on `presence/{uid}/n` |
| Username | 3–16 ASCII letters, digits or `_` (`USERNAME_RE`), whose key does not begin with `guest` (`isUsername(name)`). It keeps its letter case for display. | rules on `profiles/{uid}/n` |
| Username key | `usernameKey(name)`: lowercase, then the folds `0→o`, `1→l`, `i→l`, `rn→m`, `vv→w`, in this order, each replacing every occurrence (`USERNAME_FOLDS`). The result is 2–16 characters without `0`, `1` and `i` (`USERNAME_KEY_RE`). Names that look alike have one key, so only one player can own them: `Willow`, `WiIlow` and `vvill0w` are all `wlllow`. The rules fold with the same string operations, and a test keeps the two equal. | rules on `usernames/$key` and `profiles/{uid}/k` |
| Email for an inbox | Lowercased, ASCII letters, digits, `.`, `_` and `-`, then `@` and a domain (`PLAIN_EMAIL_RE`, `isPlainEmail(email)`). Everything else is refused: a `+`, but also an apostrophe or a letter outside a–z. Tell the player that the address has a character we can't use. | rules on `em/$ekey` |
| Inbox key | `emailKey(email)`: lowercase; `googlemail.com` becomes `gmail.com`, where the dots of the name are dropped; every `.` that is left becomes `,`, because a key can't hold a dot (`EMAIL_KEY_RE`). `A.Lice@googlemail.com` gives `alice@gmail,com`. The same operations as the rules' `EKEY` (§4.11). | rules on `em/$ekey` |
| Picture | Two characters (`PICTURE_RE`, `isPicture(v)`): which being, `a` … `f`, then which frame, `0` … `6` (`src/ui/portrait.ts`). Every picture is everybody's. A player without one is shown the picture that follows from the uid (`pictureOf`). | rules on `profiles/{uid}/i` and `presence/{uid}/i` |
| Card back | Five characters (`SKIN_RE`, `isSkin(v)`; `src/ui/skin.ts`): the pattern, `0` … `9`; the colors of the ground, of the pattern and of the frame, each `0` … `9` or `a` … `h`; the emblem, `0` (none) … `9` or `a` … `e`. Most parts are everybody's, the others have to be earned or bought (§4.16). No card back means the game's own. | rules on `profiles/{uid}/s` and `setup/c/{uid}/k` |
| Season key | `S` and 1–4 digits (`SEASON_KEY_RE`), never a bare number (fact 5). | rules on `lb/$s` |
| Elo row key | `r00` … `r32` (`ELO_ROW_RE`). | rules on `meta/qa` and `meta/qb`, before any lookup (fact 13) |
| Dispute record key | `{mid}_{uid}` (`DISPUTE_RECORD_KEY_RE`, `disputeRecordKey(mid, uid)`). One flat list, so one query finds the newest. | rules on `mod/disputes/$k` |
| Lineage slot | `e000` … `e249` (`LINEAGE_SLOT_RE`, `lineageSlot(i)`): one for each of the `LINEAGE_MAX` lessons of a lineage. | rules on `lineage/$uid/e/$slot` |
| Lineage code | Lowercase letters, digits and the marks `_ : ; , . \| > = + -` (`LINEAGE_CODE_RE`): a lesson's situation and move, in the card codes of `src/game/lineage/`. | rules on a lesson's `k` and `m`; `lessonOf` (`src/net/lineageRecord.ts`) |
| UTC day | `utcDay(ms)`, days since the epoch. | rules (`DAY`, §4.11) |
| Timestamps | Milliseconds since the epoch, server time. | rules (`=== now`) |

## 3. Constants

These are built into the client and the rules; the security rules are generated from them. They are never `/config` values: the timers are part of every game's digest and of the rules, so a live edit would desync running matches. The values the owner can change live (caps, SP, the Elo table, chat limits, switches) are in `/config` (§4.14).

Tests use the **test values** (`TEST_LIMITS`): the emulator's `now` is real time, so rules and E2E tests really wait. Generate the test rules from `TEST_LIMITS` and inject the same object into the client. The two-browser suites use `E2E_LIMITS` (`src/net/limits.ts`), which is `TEST_LIMITS` with more room where two real browsers race a deadline.

<!-- contract-constants:begin -->
| Name | Value | Test value | Unit | Enforced by | Meaning |
|---|---|---|---|---|---|
| `PROTOCOL_VERSION` | 11 | 11 | version | rules, clients | Carried as `v` by queue entries and match meta; the rules accept only this value. A client older than `config/version/engine` asks for a reload. |
| `clockDelayMs` | 2000 | 200 | ms | engine, clients | From the moment the game begins to wait for a player until their turn clock runs (§6.8). |
| `turnClockMs` | 61000 | 2000 | ms | engine, clients | The turn clock in one's own turn. |
| `answerClockMs` | 45000 | 2000 | ms | engine, clients | The turn clock in the other player's turn, and the most that some of the added time fills it up to. |
| `ropeMs` | 30000 | 1000 | ms | engine, clients | The last part of a clock, shown as the rope. |
| `extraTimeMs` | 30000 | 1000 | ms | engine, clients | One extra time. |
| `extraTimeMax` | 4 | 4 | times | engine | The most extra times a player keeps. |
| `quickTurns` | 3 | 3 | turns | engine | Turns of one's own without the rope that earn an extra time. |
| `addedSecondMs` | 1000 | 20 | ms | engine | One second of the time that moves and steps add. |
| `idleMs` | 150000 | 5000 | ms | engine | A player who was asked this long without an answer of their own loses when their turn clock runs out (`afk`). |
| `gameClockMs` | 900000 | 60000 | ms | rules, engine, clients | The game clock: a player's time for the whole game. At its end they lose (`time`). |
| `turnGraceMs` | 15000 | 1000 | ms | rules, clients | Network grace: the waiting player claims a timeout this long after the deadline (§6.8), and the rules let them this long after the last move, or after the end of the game clock (§4.7). That long after the end of their own game clock a player can't play on. |
| `abandonMs` | 90000 | 3000 | ms | rules | Opponent's match presence off this long: the present player may claim `abandon`. Starts when the server notices the disconnect. |
| `noShowMs` | 60000 | 2000 | ms | rules | From `meta.at`: a committed player whose opponent never committed may void (`noshow`). |
| `revealMs` | 30000 | 2000 | ms | rules | From the later commit: a revealed player whose opponent has not revealed wins (`noreveal`). |
| `ancientMs` | 60000 | 2000 | ms | rules | From the later reveal: the Ancient pick window. After it a player who picked may void a casual match, or wins a ranked one (`noancient`). |
| `disputeWindowMs` | 180000 | 2000 | ms | rules, clients | From `claim.at`: a claim nobody disputed is final, whatever presence says (§4.9). |
| `queueStaleMs` | 120000 | 3000 | ms | rules | A queue entry this old whose owner's presence is off may be deleted by anyone. |
| `queueMaxAgeMs` | 600000 | 10000 | ms | rules, clients | A queue entry this old may be deleted by anyone, whatever its owner's presence says; clients no longer pair with it. |
| `challengeMs` | 60000 | 3000 | ms | rules, clients | So long a friend may accept a challenge (§4.20). |
| `staleMatchMs` | 86400000 | 10000 | ms | rules | A match this old with no claim may be voided (`stale`). |
| `maxSeq` | 3000 | 60 | actions | rules | Highest action seq; a match whose head reached it may be voided (`maxseq`). |
| `actionMaxLen` | 512 | 512 | characters | rules, `parseAction` | Longest canonical action JSON (`actions/{key}/a`). |
| `maxActsPerPlayer` | 1499 | 29 | actions | rules | Actions one player may write in a match (`head.na`, `head.nb`). Past it only `BUDGET_FREE_ACTIONS` are accepted from that player (§4.7). |
| `PRESENCE_GAP_MS` | 2000 | 2000 | ms | rules, clients | Shortest time between two writes that leave a lobby presence row online (§4.1). |
| `QUEUE_JOIN_GAP_MS` | 2000 | 2000 | ms | rules, clients | Shortest time between two writes of a casual queue entry by one player (§4.2). |
| `ACTION_MAX_IDS` | 52 | 52 | ids | `parseAction` | Most ids in one id list of an action. |
| `EVOLVE_MAX_WP` | 99 | 99 | WP | `parseAction` | Largest `wp` an `evolve` action may carry; the engine checks the real bound. |
| `DISPUTE_WHY_MAX_LEN` | 64 | 64 | characters | rules | Longest `why` in a dispute; every dispute reason fits. |
| `RULING_NOTE_MAX_LEN` | 200 | 200 | characters | rules | Longest `note` of a ruling or a dispute review. |
| `DISPUTE_DETAIL_MAX_LEN` | 200 | 200 | characters | rules | Longest `d` in a dispute's diagnostics (§4.13). |
| `DISPUTE_UA_MAX_LEN` | 160 | 160 | characters | rules | Longest `ua` there. |
| `DISPUTE_BUILD_MAX_LEN` | 40 | 40 | characters | rules | Longest `cv` there. |
| `ACTION_KEY_MAX_SEQ` | 999999 | 999999 | seq | path builders | Largest seq a 6-digit action key holds; `maxSeq` must not exceed it. |
| `DAY_MS` | 86400000 | 86400000 | ms | rules, clients | One UTC day. Daily caps and SP count days: `utcDay(t)` is the rules' `(now - now % 86400000) / 86400000`. |
| `LOBBY_QUERY_MAX` | 200 | 200 | rows | rules, clients | Largest `limitToFirst(n)` of the lobby's online query on `presence` (§4.1). |
| `QUEUE_QUERY_MAX` | 100 | 100 | entries | rules, clients | Largest `limitToFirst(n)` of the matchmaking query on `mm/q` (§4.2). |
| `RANKED_QUEUE_QUERY_MAX` | 100 | 100 | entries | rules, clients | The same for `mm/r` (§4.12). |
| `CHALLENGES_QUERY_MAX` | 20 | 20 | rows | rules, clients | Largest `limitToFirst(n)` of the challenges to one player, on `chal` (§4.20). |
| `LB_QUERY_MAX` | 100 | 100 | rows | rules, clients | Largest `limitToLast(n)` of the leaderboard query on `lb/{season}` (§4.12). |
| `HISTORY_QUERY_MAX` | 50 | 50 | rows | rules, clients | Largest `limitToLast(n)` on `history/{uid}` (§4.12). |
| `DISPUTES_QUERY_MAX` | 100 | 100 | records | rules, clients | Largest `limitToLast(n)` on `mod/disputes` (§4.13). |
| `CUP_QUERY_MAX` | 50 | 50 | rows | rules, clients | Largest `limitToLast(n)` of a cup's table, on `cup/{k}/s` (§4.17). |
| `PAST_RING` | 20 | 20 | games | rules, clients | Games each player's list of past games keeps, `past/{uid}` (§4.18). |
| `LINEAGE_MAX` | 250 | 250 | lessons | rules, clients | Lessons a player's lineage holds, in slots `e000` … `e249` (§4.19). |
| `LINEAGE_KEY_MAX` | 120 | 120 | characters | rules, clients | Longest situation `k` of a lesson. |
| `LINEAGE_MOVE_MAX` | 48 | 48 | characters | rules, clients | Longest move `m` of a lesson. |
| `LINEAGE_N_MAX` | 999 | 999 | times | rules, clients | Most confirmations `n` of a lesson. |
| `LINEAGE_GAIN_MAX` | 1000 | 1000 | WP | rules, clients | Largest average gain `g` of a lesson, in Willow's measure of a position. |
| `LINEAGE_USES_MAX` | 99999 | 99999 | uses | rules, clients | Most uses `u` of a lesson by Willow. |
| `LINEAGE_GAP_MS` | 5000 | 5000 | ms | rules, clients | Shortest time between two writes of a lineage that keep it; Forget may come at any time (§4.19). |
| `NEWS_TITLE_MAX` | 40 | 40 | characters | rules, clients | Longest title of a piece of news (§4.14). |
| `NEWS_TEXT_MAX` | 100 | 100 | characters | rules, clients | Longest text of one. |
| `NIGHTS_NEEDED` | 7 | 7 | days | rules, clients | UTC days with a ranked win that the achievement `nights` asks for (§4.15). |
| `GIANT_GAIN` | 20 | 20 | points | rules, clients | Rating points of one win that `giant` asks for. |
| `CUP_CROWN_MIN` | 12 | 12 | points | rules, clients | Points of a cup's first place that `champion` and the crown ask for (§4.17). |
| `CUP_RUN` | 3 | 3 | wins | rules, clients | From this win in a row on, all of them in the cup, a win brings `config/cup/run`. |
| `CUP_SIGN_UP_GAP_MS` | 60000 | 60000 | ms | rules, clients | Shortest time between two updates that sign one player up; taking a sign-up back is free (§4.17). |
| `DEBUG_LOGS_KEPT` | 5 | 5 | logs | clients | Debug logs a client keeps on the device (§9). |
<!-- contract-constants:end -->

Invariants (tested for the production, test and two-browser values): `clockDelayMs`, `ropeMs` and `turnGraceMs` are shorter than `answerClockMs`; `answerClockMs <= turnClockMs < idleMs`; `5 × idleMs < gameClockMs`; `maxActsPerPlayer = maxSeq / 2 - 1`; `maxSeq <= ACTION_KEY_MAX_SEQ`. In production also `2 × (gameClockMs + turnGraceMs) < staleMatchMs` (1,830 s < 86,400 s: the game always waits for one of the two, so while a client is there to claim, both game clocks are over long before the match is stale) and `disputeWindowMs > abandonMs`. `onlineGameConfig()` is `{pregameMs, clock}`: `pregameMs` is `ancientMs`, and `clock` holds the ten limits from `clockDelayMs` to `gameClockMs`. It is part of the game's state, and so of every digest. `turnGraceMs` is not in it.

<!-- contract-vocab:begin -->
| Vocabulary | Values |
|---|---|
| `ACTION_TYPES` | `selectAncient`, `reselectAncient`, `advancePhase`, `endTurn`, `passPriority`, `playCard`, `declareAttackers`, `declareBlockers`, `withdrawBlockers`, `finishBlocks`, `chooseDamageMode`, `useAncient`, `recycle`, `exileCancel`, `sacrificeLandscape`, `discardThree`, `ritualAdd`, `ritualRemove`, `ritualDraw`, `ritualForm`, `resolveRitualTarget`, `cancelRitualTarget`, `cultivate`, `study`, `evolve`, `nourish`, `lastBreath`, `sacAncientAndLandscapes`, `discard`, `concede`, `claimTimeout`, `claimAbandon` |
| `BUDGET_FREE_ACTIONS` | `concede`, `claimTimeout`, `claimAbandon` |
| `ANCIENT_IDS` | `nest_of_swarm`, `misty_isle`, `smoldering_volcano`, `cavern_of_the_see`, `field_of_imagination` |
| `MATCH_MODES` | `casual`, `ranked` |
| `PRESENCE_STATUSES` | `lobby`, `queue`, `match`, `willow` |
| `CLAIM_WHYS` | `game`, `concede`, `afk`, `time`, `abandon`, `noreveal`, `noancient` |
| `FORFEIT_WHYS` | `abandon`, `noreveal`, `noancient` |
| `FINAL_AT_ONCE_WHYS` | `abandon`, `noreveal`, `noancient`, `concede` |
| `HISTORY_WHYS` | `game`, `concede`, `afk`, `time`, `abandon`, `noreveal`, `noancient`, `ruled` |
| `PAST_RESULTS` | `won`, `lost`, `none` |
| `VOID_WHYS` | `noshow`, `noancient`, `stale`, `maxseq`, `version` |
| `DISPUTE_WHYS` | `parse`, `illegal`, `digest`, `toAct`, `claim`, `reveal`, `start` |
| `DISPUTE_REVIEWS` | `upheld`, `rejected`, `engine`, `unclear` |
| `END_REASONS` | `life`, `landscapes`, `imagination`, `everyKind`, `deck`, `noLandscapes`, `finalBlow`, `concede`, `afk`, `time`, `abandon`, `noancient` |
| `CONFIG_FLAGS` | `ranked`, `chat`, `dm`, `chatRead`, `challenge` |
| `CHAT_READ_MODES` | `all`, `accounts`, `none` |
| `NEWS_SLOTS` | `n0`, `n1`, `n2`, `n3`, `n4` |
| `NEWS_PLACES` | `play`, `cup`, `profile`, `achievements`, `skins`, `leaderboard`, `friends` |
| `RESERVED_USERNAMES` | `admin`, `administrator`, `mod`, `moderator`, `staff`, `system`, `support`, `help`, `official`, `owner`, `root`, `server`, `scape`, `scapebot`, `willow`, `player`, `null`, `undefined`, `everyone`, `here`, `dev`, `you`, `me`, `opponent`, `friend`, `bot` |
| `CUP_ACHIEVEMENTS` | `bronze`, `silver`, `gold`, `champion` |
| `MATCH_ACHIEVEMENTS` | `first`, `giant`, `imagine`, `nest_of_swarm`, `misty_isle`, `smoldering_volcano`, `cavern_of_the_see`, `field_of_imagination` |
| `REPORTED_ACHIEVEMENTS` | `willow`, `teacher`, `ritual`, `above`, `times`, `thread`, `untouched` |
| `ACHIEVEMENT_IDS` | `first`, `win1`, `win10`, `win50`, `run3`, `run5`, `settled`, `expert`, `master`, `nights`, `bronze`, `silver`, `gold`, `champion`, `giant`, `imagine`, `nest_of_swarm`, `misty_isle`, `smoldering_volcano`, `cavern_of_the_see`, `field_of_imagination`, `willow`, `teacher`, `ritual`, `above`, `times`, `thread`, `untouched` |
| `SHOP_ITEMS` | `bone`, `ink` |
| `TOP_LEVEL_NAMES` | `presence`, `mm`, `matches`, `active`, `chal`, `usernames`, `profiles`, `em`, `ratings`, `history`, `lb`, `wallet`, `rk`, `ach`, `shop`, `cup`, `past`, `lineage`, `rate`, `chat`, `mchat`, `dm`, `dml`, `friends`, `freq`, `blocks`, `prefs`, `mod`, `admins`, `mods`, `premium`, `config` |
<!-- contract-vocab:end -->

The vocabularies of chat, friends and moderation (`RATE_KINDS`, `EMOTES`, `REPORT_KINDS`, `MOD_ACTS`, …) are in `docs/multiplayer/SOCIAL.md`.

## 4. Data layout and who writes what

All paths are from the database root. **NR** means the database as it will be after the whole update; **root** means before it (fact 1). "Participant" means `auth.uid` is `meta.a` or `meta.b` of the match; **other** is the participant who is not `auth.uid` (the client's `otherPlayer(meta, uid)`). Every write needs `auth != null`. Reads of possibly-missing data are guarded with `exists()` or a type check first (fact 4); the notes below name the places where data may legitimately be missing.

<!-- contract-paths:begin -->
| Path | Builder | Value | Writers (summary) |
|---|---|---|---|
| `presence/{uid}` | `presencePath(uid)` | `{on, at, n, st?, i?}` | the owner, plus its onDisconnect |
| `mm/q/{uid}` | `queueEntryPath(uid)` | `{at, v, claim?}` | the owner; anyone may delete a stale entry |
| `mm/q/{uid}/claim` | `queueClaimPath(uid)` | `{by, m}` | the pairing player, once, in the pairing update |
| `mm/r/{uid}` | `rankedQueueEntryPath(uid)` | `{at, v, r, claim?}` | the owner; anyone may delete a stale entry (§4.12) |
| `mm/r/{uid}/claim` | `rankedQueueClaimPath(uid)` | `{by, m}` | the pairing player, once, in the ranked pairing update |
| `active/{uid}` | `activePath(uid)` | mid | the pairing update, or the yes to a challenge; cleared by its owner after a result, and by the other player too after a void or a dispute; anyone signed in may delete it where there is none |
| `chal/{uid}` | `challengePath(uid)` | `{to, n, at, v, r?}` | the challenger; it or the friend deletes it (§4.20) |
| `chal/{uid}/r` | `challengeAnswerPath(uid)` | mid, or `-` for no | the friend, once |
| `matches/{mid}` | `matchPath(mid)` | the match | (read root for participants and admins) |
| `matches/{mid}/meta` | `metaPath(mid)` | `{a, b, mode, v, at}`; ranked: also `{ra, rb, ga, gb, qa, qb, sa, sb, pl}` | `a`, once, in the pairing update or with the yes to a challenge |
| `matches/{mid}/setup` | `setupPath(mid)` | `{c, r, anc}` | (container) |
| `matches/{mid}/setup/c/{uid}` | `commitPath(mid, uid)` | `{h, at, k?}` | the owner, once |
| `matches/{mid}/setup/r/{uid}` | `revealPath(mid, uid)` | `{s, at}` | the owner, once, after both commits |
| `matches/{mid}/setup/anc/{uid}` | `pickPath(mid, uid)` | `{d, at}` | the owner, once, after both reveals |
| `matches/{mid}/head` | `headPath(mid)` | `{seq, by, at, toAct, h, na, nb, ws, pw, ta, tb}` | the start marker, then every move (§4.7) |
| `matches/{mid}/actions` | `actionsPath(mid)` | the log | (container) |
| `matches/{mid}/actions/{key}` | `actionPath(mid, n)` | `{by, a, at, h}` | the mover, once, with head seq n; `key = actionKey(n)` |
| `matches/{mid}/presence/{uid}` | `matchPresencePath(mid, uid)` | `{on, at}` | the owner, plus its onDisconnect |
| `matches/{mid}/result` | `resultPath(mid)` | `{claim, ok, dispute, void, applied, ruling}` | (container) |
| `matches/{mid}/result/claim` | `claimPath(mid)` | `{w, why, by, at, seq?, h?}` | a participant, once (§4.9) |
| `matches/{mid}/result/ok/{uid}` | `okPath(mid, uid)` | number | the claimer's opponent, once |
| `matches/{mid}/result/dispute/{uid}` | `disputePath(mid, uid)` | `{seq, why, at, v}` | the owner, once, before the claim is final |
| `matches/{mid}/result/void` | `voidPath(mid)` | `{why, by, at}` | a participant, once |
| `matches/{mid}/result/applied` | `appliedPath(mid)` | `{w, da, db, by, at}` | ranked: a participant or an admin, once, in the apply (§6.12) |
| `matches/{mid}/result/ruling` | `rulingPath(mid)` | `{w, by, at, note?, log}` | ranked: an admin, once, after a no contest |
| `usernames/{key}` | `usernamePath(key)` | uid, or `-` for a reserved name | an account, once, with its profile; `key = usernameKey(name)` |
| `profiles/{uid}` | `profilePath(uid)` | `{n, k, at, i?, s?}` | the account, once, with its username; later only `i` and `s` |
| `em/{ekey}` | `inboxPath(ekey)` | uid | a verified account, once; `ekey = emailKey(its email)` |
| `ratings/{uid}` | `ratingPath(uid)` | `{r, g, w, l, st, bs, best, dd, dn, at, m?}` | the owner, once, with the first values; then the apply, or the owner for a placement game against Willow (§4.12) |
| `history/{uid}` | `historyPath(uid)` | the player's ranked games | (container) |
| `history/{uid}/{mid}` | `historyRowPath(uid, mid)` | `{o, n, w, d, r, why, at}` | the apply, once |
| `lb/{season}` | `leaderboardPath(season)` | the season's board | (container) |
| `lb/{season}/{uid}` | `leaderboardRowPath(season, uid)` | `{r, n}` | anyone, but only the exact truth; in practice the apply, or the count of the placement game against Willow that places |
| `wallet/{uid}` | `walletPath(uid)` | `{sp, fw, m}` | the apply |
| `rk/pend/{uid}` | `rkPendPath(uid)` | mid | the ranked pairing update; cleared by either player or an admin once that match is settled; anyone signed in may delete it where there is none |
| `rk/pp/{x}/{y}` | `rkPpPath(x, y)` | `{d, n, m}` | the ranked pairing update, both directions |
| `rk/pair/{x}/{y}` | `rkPairPath(x, y)` | `{d, n, m}` | the apply, both directions |
| `rk/dz/{uid}` | `rkDzPath(uid)` | `{n, m, log?}` | a match's first ranked dispute, for both players; admins |
| `rk/pz/{x}/{y}` | `rkPzPath(x, y)` | mid | a match's first ranked dispute, both directions; deleted with the ruling |
| `rk/wt/{uid}` | `rkWtPath(uid)` | `{at}` | the owner, in the update that ends its ranked search for a placement game against Willow; deleted with the game's count, by the owner, or with its next ranked join |
| `ach/{uid}` | `achievementsPath(uid)` | what the player has unlocked | (container) |
| `ach/{uid}/{id}` | `achievementPath(uid, id)` | number, mid, or a cup's key | the account, once each (§4.15) |
| `ach/{uid}/days` | `winDaysPath(uid)` | `{n, d}` | the account, once for each day with a ranked win |
| `shop/{uid}` | `shopPath(uid)` | what the player has bought with SP | (container) |
| `shop/{uid}/{item}` | `shopItemPath(uid, item)` | number | the account, once each (§4.16) |
| `cup/{k}/s` | `cupRowsPath(k)` | everybody's points in that cup | (container) |
| `cup/{k}/s/{uid}` | `cupRowPath(k, uid)` | `{n, p, w, l, g, at}` | the account, once for each game of the cup (§4.17) |
| `cup/{k}/top` | `cupTopPath(k)` | `{u, n, p}` | who takes the first place |
| `cup/{k}/in/{uid}` | `cupEntryPath(k, uid)` | number: when the player signed up | the account, for itself; deleted when it takes that back (§4.17) |
| `cup/{k}/n` | `cupCountPath(k)` | number: how many have signed up | who signs up or takes it back, by one |
| `rate/{uid}/cup` | `cupStampPath(uid)` | `{at}` | the account, with each sign-up |
| `past/{uid}` | `pastPath(uid)` | the player's last `PAST_RING` online games | (container) |
| `past/{uid}/{slot}` | `pastRowPath(uid, n)` | `{s, m, k, c?, o, n?, r, a?, b?, t, l, d?, at}` | the owner, after the game's result (§4.18) |
| `lineage/{uid}` | `lineagePath(uid)` | `{on, v, at, e?}`; `e/{slot}` = `{k, m, n, g, u, at}` | the owner, a verified account with its inbox, one version more at each write, `LINEAGE_GAP_MS` apart; the owner deletes it at any time (§4.19) |
| `mod/disputes/{mid}_{uid}` | `disputeRecordPath(mid, uid)` | `{m, u, k, why, seq, at}` | the disputer, once (§4.13) |
| `mod/disputes/{mid}_{uid}/x` | `disputeDiagnosticsPath(mid, uid)` | `{v, hp?, hx?, d?, ua?, cv?}` | the disputer, once, after the record |
| `mod/disputes/{mid}_{uid}/rv` | `disputeReviewPath(mid, uid)` | `{by, r, at, note?, log}` | an admin, once |
| `config` | `configPath()` | §4.14 | the owner, from the console or a tool |
| `config/flags/{flag}` | `configFlagPath(flag)` | boolean; for `chatRead` one of `CHAT_READ_MODES` | admins |
| `config/news/{slot}` | `newsPath(slot)` | `{t, b, go?, from, end, log}` | admins |
<!-- contract-paths:end -->

The path builders throw on a malformed uid, mid, seq or key, so bad data can never address another node. Value shapes are the TypeScript interfaces in `contract.ts` (`MatchMeta`, `RankedMeta`, `MatchHead`, `ActionEntry`, `RatingRow`, …); `Stamped<T>` is the write-side shape with `at: serverTimestamp()`.

**Updates.** Every write to more than one path has a builder. It returns one map for `update(ref(db), map)`, which the database takes whole or not at all. The builders are pure: they work on what the caller has just read and compute exactly the values the rules check, so after a refusal read again and rebuild.

| What | Builder | Writes |
|---|---|---|
| Casual pairing (§6.2) | `pairUpdate(mid, a, b, ts)` | the meta, both `mm/q` claims, both `active` locks |
| Challenge to a friend (§6.13) | `challengeUpdate(input, ts)` | `chal/{me}`, `rate/{me}/chal`; deletes `mm/q/{me}` and `mm/r/{me}` |
| Yes to a challenge (§6.13) | `acceptChallengeUpdate(mid, me, from, ts)` | the meta, `chal/{from}/r`, both `active` locks; deletes `chal/{me}`, `mm/q/{me}` and `mm/r/{me}` |
| No to a challenge (§6.13) | `declineChallengeUpdate(from)` | `chal/{from}/r` |
| Ancient pick (§6.4) | `pickUpdate(mid, uid, d, ts)` | `setup/anc/{uid}` |
| Start marker (§6.4) | `startUpdate(mid, by, toAct, h, ts, since?)` | `head` at seq 0 |
| Move (§6.5) | `moveUpdate(move, ts, before)` | the action and the `head`, and the claim when the move ends the game |
| Username (§4.11) | `claimUsernameUpdate(uid, name, ts, picture?)` | `usernames/{key}`, `profiles/{uid}` |
| Inbox (§4.11) | `inboxClaimUpdate(uid, email)` | `em/{ekey}` |
| First rating (§4.12) | `initRatingUpdate(uid, start, ts)` | `ratings/{uid}` |
| A placement game against Willow begins (§4.12) | `willowTicketUpdate(uid, ts)` | deletes `mm/r/{uid}`; `rk/wt/{uid}` |
| A placement game against Willow counts (§4.12) | `willowPlacementUpdate(uid, old, day, ts, {place, board})` | `ratings/{uid}`; deletes `rk/wt/{uid}`; if it places and the player is not banned, `lb` |
| Ranked pairing (§6.12) | `rankedPairUpdate(input, ts)` | the meta; for both players the `mm/r` claim, `active`, `rk/pend` and `rk/pp` |
| Apply (§6.12) | `applyUpdate(input, ts)` | `applied`; for both players `ratings`, `history`, `rk/pair`, `wallet` and, if placed, `lb`; deletes locks |
| Apply with the loser's consent (§6.12) | `okAndApplyUpdate(input, ts)` | the same and `ok/{me}` |
| Casual dispute (§4.9) | `resultDispute(input, ts)` | the dispute alone (its value, for `disputePath()`) |
| Ranked dispute (§4.13) | `rankedDisputeUpdate(input, ts)` | the dispute and its record; for the match's first one also `rk/dz` and `rk/pz` of both players; deletes locks |
| Record of a casual dispute (§4.13) | `disputeRecordUpdate(input, ts)` | the record, `rate/{me}/disp` |
| Review of a dispute (§4.13) | `disputeReviewUpdate(input, ts)` | the record's `rv`, its `mod/log` entry |
| Ruling (§4.13) | `rulingUpdate(input, ts)` | the ruling, and for a disputed match both `rk/dz` counts down and both `rk/pz` markers gone, with their `mod/log` entries; on request the reviews and the whole apply |
| Switch (§4.14) | `configFlagUpdate(flag, value, by, log, ts)` | `config/flags/{flag}`, its `mod/log` entry |
| News (§4.14) | `newsUpdate(slot, row, by, log, ts)` | `config/news/{slot}`, its `mod/log` entry |
| Willow's lineage (§4.19) | `lineageUpdate(uid, w, ts)` | `lineage/{uid}`: `on`, `v` one more, `at`, and each slot that changed, or its delete |

### 4.1 `presence/{uid}`: lobby presence

`{on: boolean, at: number, n: string, st?: 'lobby' | 'queue' | 'match' | 'willow', i?: string}`

- **Write:** `auth.uid === $uid`; never deleted (`newData.exists()`); `on` is a boolean; `at === now`; `n` is a guest name (`/^Guest-[0-9]{1,6}$/`) or exactly the account's own username, root `profiles/{uid}/n`; `st` is absent or one of the four statuses; `i` is absent or a picture (§2), also a guest's; no other children. Nothing that the onDisconnect write's `on: false` needs can change during a session, so it still lands when it fires (fact 3).
- **The gap:** a write that leaves the row online comes at least 2 s after the row's stored `at` (`PRESENCE_GAP_MS`), because it reaches everybody in the lobby. A player's first row needs no gap, and neither does a write that leaves the row offline, so going offline always works. The armed `onDisconnect().update({on: false, at})` is checked child by child, and its `{at}` alone leaves an online row online. So inside the gap arming it is refused, and when it fires inside the gap only `on: false` lands: `at` keeps the time of the last online write.
- **The name is checked on the child `n` whenever it is written, and on the row while `on` is `true`:** who is online has a guest name or its current username. One write is exempt: a row that is online already and keeps its `st` may move `at` (once the gap has passed) under any name, because the armed `onDisconnect().update({on: false, at})` is checked like that. So a player whose profile has changed or gone arms again and then writes the whole row with its other name; until then it can't go online or change its status. Root is the database before the write: claim the username first and write presence once that has succeeded; both in one update are refused. The rules can't remove a row: whoever deletes a profile by hand deletes that player's presence row too.
- **Row shapes:** a row has `on`, `at` and `n` (and maybe `st` and `i`), or it is an offline **fragment** with no `n`, `st` and `i` whose `on` is not `true`, such as `{on: false, at}`. The emulator checks an armed `onDisconnect().update()` child by child when it is armed (first `{on: false}`, then `{at}`, each merged with the stored row), and the client arms it before its first `set()`, so the rule must accept the fragment; for the same reason no check but the gap may refuse `{at}` alone. A bare value in place of the row is refused. A fragment is never online, so it never shows in the lobby query and never satisfies pairing's `presence/{b}/on === true` (§4.4).
- **Client** (`src/net/presence.ts`): whenever `.info/connected` turns true, read `presence/{me}/at` once and wait for the rest of its gap; then, once per connection, `onDisconnect(presence/{me}).update({on: false, at: serverTimestamp()})`; then `set(presence/{me}, {on: true, at: serverTimestamp(), n, st, i})` (without `i` while the player has chosen no picture). `update` keeps the rest, so the fired write still validates. A new status, name or picture is the same `set` of the whole row, at most one a gap: what changes meanwhile goes out together in the next one, so it can show up to 2 s late. A write that is refused all the same (another tab or device of the player wrote in between) is tried again a gap later, three times in all. `at` is the time of the last online write, or of going offline when that came after the gap.
- **Self-heal:** listen to your own `presence/{me}` and, while connected, write `on: true` again, a gap later, whenever it reads `on: false`. A late onDisconnect from an earlier, silently dropped connection can fire after you have reconnected (fact 3). A tab that another one has taken over from writes the row no more (`quiet()` in `src/net/presence.ts`): its write would use up the gap that the new tab needs. Its handler stays armed until the new tab has arrived.
- **The owner's sweep** (`tools/prune/sweep.mjs`, OPERATIONS "Pruning old matches"): as the owner, it sets a row offline that says online and that nobody has written for 12 hours or more (`--hours` for another age), writing `on: false` and `at` (the server's time) and nothing else. A connected client heals it about 2 s later (above).
- **Read:** any signed-in user may read one `presence/{uid}`. Who is online is the query `orderByChild('on').equalTo(true).limitToFirst(n)`, `n ≤ LOBBY_QUERY_MAX` (200), on `presence` (`.indexOn: ["on"]`). The lobby follows it with n = 101 for as long as it is open (`LOBBY_ONLINE_LIMIT`), for the list and for the number of players online on every tab: exact up to 100, as many as the free plan lets be connected, then "100+". There is no counter row: an onDisconnect write could not be proven to lower it, and a script could keep it wrong. The opponent's display name comes from here.

### 4.2 `mm/q/{uid}`: the casual quick-match queue

`{at: number, v: number, claim?: {by: uid, m: mid}}`. No heartbeat (the critique's fix): onDisconnect removes the entry.

- **Join (create or replace own entry):** `auth.uid === $uid`; root `active/{uid}` does not exist; NR `chal/{uid}` does not exist, so a join takes back a challenge to a friend (§4.20); an existing entry has no `claim`; `at === now`; `v === PROTOCOL_VERSION`; no `claim` in the new value; no other children; and the same update writes the player's join stamp: NR `rate/{uid}/q/at === now`, root `…/at !== now`.
- **The join stamp `rate/{uid}/q` = `{at}`:** `at === now`, at least 2 s after the stored one (`QUEUE_JOIN_GAP_MS`). Written by its owner only, never deleted. Each join changes what every searcher reads, and a leave deletes the entry, so the entry can't keep the time. Leaving needs no stamp and no gap. The ranked queue has none (§4.12): a join there takes a verified account, its own rating row, no ban and `flags/ranked`.
- **Leave:** the owner may always delete its own entry (also through `onDisconnect().remove()`).
- **Stale delete:** anyone signed in may delete an existing entry when its owner's presence is not on (`presence/{uid}` missing, or its `on` is not `true`) and `now - data.at >= queueStaleMs`.
- **Too-old delete:** anyone signed in may delete an existing entry once `now - data.at >= queueMaxAgeMs` (10 min), whatever its owner's presence says. A presence row is its owner's own write and needs no connection, so an entry whose owner only claims to be online must still expire; without this, about 100 such entries written once over REST would fill every client's queue query for good. An honest player who waits that long is deleted too and writes a new entry (§6.2), so it loses its place. No owner write can keep the place, since every one stamps `at === now`; a rule that let one keep it would let a script keep its entries alive the same way.
- **Claim slot `mm/q/{uid}/claim`:** written once (`!data.exists()`), only in the pairing update (§6.2): `newData.by === auth.uid`; `newData.m` is a string with the mid format (check this before building paths from it); root `mm/q/{uid}` exists with `v === PROTOCOL_VERSION` and still exists in NR; root `matches/{m}/meta` does not exist and NR `matches/{m}/meta/a === auth.uid`, with NR `meta/a` or `meta/b` equal to `$uid`; children are exactly `by` and `m`. A claim is never edited; it disappears with its entry.
- **Read:** signed-in users, only as `orderByChild('at').limitToFirst(n)`, `n ≤ QUEUE_QUERY_MAX` (100), on `mm/q` (`.indexOn: ["at"]`), with or without a `startAt` (§6.2 reads from the player's own position with `startAt(at, uid)`); the owner may also read `mm/q/{uid}`.

### 4.3 `active/{uid}`: one match per player

A mid string, for casual and ranked matches alike.

- **Set:** only in the pairing update, or with the yes to a challenge (§4.20): `!data.exists()`; `newData` is a string with the mid format, naming a match created in this update (root `matches/{m}/meta` absent, NR present) whose NR `a === auth.uid` and whose NR `a` or `b` is `$uid`.
- **Clear (delete only):** by `$uid` or by the other participant of the match `data.val()`, once NR `matches/{data}/result/void` or `…/dispute` exists (so also in the same update that writes it); by `$uid` alone while it has a `…/claim`, because the lock brings its owner back to a claim that they can still dispute; or by either of the two when `$uid` has no seat in that match: root `matches/{data}/meta` does not exist, or neither its `a` nor its `b` is `$uid` (two others used a pruned match's id again). Never edited.
- **A delete that changes nothing** is allowed to anyone signed in: no data before, none after. So a lock that is already gone can't refuse a whole apply or dispute (fact 10). A lock that names another match still does (§6.12). A signed-in player can therefore find out whether somebody has a lock.
- **Read:** the owner only.

### 4.4 `matches/{mid}/meta`

`{a: uid, b: uid, mode: 'casual' | 'ranked', v: number, at: number}`; a ranked match also has `ra`, `rb`, `ga`, `gb`, `sa`, `sb` (numbers), `qa`, `qb` (strings) and `pl` (boolean). `a` created the match; the engine's `player1` is `a`, `player2` is `b`.

- **Create once, in the pairing update or with the yes to a challenge:** `!data.exists()`; `$mid` has the mid format; `a === auth.uid`; `b` is a string with the uid format other than `a` (check before building paths from it); **the id is new to both:** an id under which either player `x` has a history row or a dispute record (root `history/{x}/{mid}` or `mod/disputes/{mid}_{x}`), or whose root `rk/dz/{x}/m` it is, is refused. The pairing client picks the id, and the prune deletes old matches but keeps those rows: a new match under such an id could never be applied or disputed, or its first dispute could leave that player's count out. A push id is always new; `v === PROTOCOL_VERSION`; `at === now`; root `presence/{b}` exists with `on === true`; root `active/{a}` and `active/{b}` do not exist, and NR both are `$mid`; **no block in either direction**: neither root `blocks/{a}/{b}` nor root `blocks/{b}/{a}` exists (SOCIAL.md). No other children. Then one of:
- **Casual** (`mode === 'casual'`, none of the ranked fields). Consent: root `mm/q/{a}` and `mm/q/{b}` exist, both without `claim` and with `v === PROTOCOL_VERSION`; NR `mm/q/{a}/claim/m === $mid` and NR `mm/q/{b}/claim/m === $mid`.
- **Casual, out of a challenge** (`mode === 'casual'`, none of the ranked fields; §4.20). `config/flags/challenge === true`. Consent: root `chal/{b}` has `to === auth.uid`, `v === PROTOCOL_VERSION`, no `r`, and a number `at` with `now - at < challengeMs`; NR `chal/{b}/r === $mid`; root `friends/{a}/{b}` and `friends/{b}/{a}` exist; and NR neither player has an entry in `mm/q` or `mm/r`.
- **Ranked** (`mode === 'ranked'`, all of the ranked fields). Everything a rating change depends on is checked here and frozen:
  - the creator is a `POSTER` (§4.11; `b` proved the same when it joined) and `config/flags/ranked === true`;
  - consent as above, on `mm/r`;
  - root `rk/pend/{a}` and `rk/pend/{b}` do not exist, and NR both are `$mid`;
  - the ratings: `ra` and `rb` are numbers equal to root `ratings/{a}/r` and `ratings/{b}/r`, `ga` and `gb` equal to their `g`, and `ra` and `rb` are at most `config/limits/maxGap` apart;
  - the stakes: `qa` and `qb` have the row key format (check before building paths from them, fact 13); root `config/elo/rows/{qa}` has `lo <= ra - rb < hi`, and `sa` is its `g`; root `config/elo/rows/{qb}` has `lo <= rb - ra < hi`, and `sb` is its `g`. One row fits each difference, so the writer has no choice;
  - placement: `pl === (ga < place || gb < place)`, with `place` = `config/elo/place`;
  - the daily cap of both: root `ratings/{x}/dd !== DAY`, or its `dn < config/limits/rankedPerDay`;
  - the pair: root `rk/pair/{a}/{b}/d !== DAY`, or its `n < config/limits/pairPerDay`; NR `rk/pp/{a}/{b}/m` and NR `rk/pp/{b}/{a}/m` are `$mid` (their own rule caps the pairings, §4.12); root `rk/pz/{a}/{b}` does not exist;
  - neither player is ranked-banned (`RBAN`, §4.11).
- Never edited or deleted.

### 4.5 `matches/{mid}/setup`: the handshake

All three are written by the owner (`auth.uid === $uid`), who must be a participant, exactly once, while root `matches/{mid}/result` does not exist; `at === now`; no other children; never deleted.

- `c/{uid}` = `{h, at, k?}`: `h` matches `/^[0-9a-f]{64}$/`; `k` is the player's card back in this match, checked as §4.16 says, or left out for the game's own.
- `r/{uid}` = `{s, at}`: allowed only once root `c/{a}` and `c/{b}` both exist; `s` matches `/^[0-9a-f]{64}$/`. The rules cannot hash; peers check `sha256(s) === h` (§6.4).
- `anc/{uid}` = `{d, at}`: allowed only once root `r/{a}` and `r/{b}` both exist; `d` is one of `ANCIENT_IDS` (an `===` chain or a whitelist regex).

### 4.6 `matches/{mid}/presence/{uid}`: match presence

`{on: boolean, at: number}`. Written by the owner, a participant; `on` boolean; `at === now`; never deleted; no other children. The rule reads only the match meta, which never changes, so the onDisconnect write passes when it fires.

- **Client:** on every connect, `onDisconnect(ref).set({on: false, at: serverTimestamp()})`, then `set(ref, {on: true, at: serverTimestamp()})`. Arm `set()`, not `update()`: an armed `update()` is checked child by child (§4.1), and `{on: false}` merged with the stored row does not pass this row's check (`on` and `at`, with `at === now`). Leaving the match screen while connected writes `{on: false, at}`, which starts the abandon clock. **Self-heal** as in §4.1, while on the match screen.
- `at` is the time of the last change: for a disconnect, the moment the server noticed it, which for a silent network drop comes after a delay (fact 3). `abandonMs` counts from there.

### 4.7 `matches/{mid}/head`

`{seq: number, by: uid, at: number, toAct: uid | '', h: string, na: number, nb: number, ws: number, pw: number, ta: number, tb: number}`, exactly these children. `toAct` is the only player who may move next, or `''` once the game is over. `na` and `nb` are the moves `a` and `b` have written so far. The last four count the **game clocks** (§6.8): `ws` is when the match began to wait for `toAct`, and `pw` when it began to wait for the other player the last time before that, so they were asked from `pw` to `ws`; `ta` and `tb` are how long `a` and `b` were asked in all their waits before those two.

Every head write: participant; `meta/v === PROTOCOL_VERSION`, because in a match of any other version nobody can replay a move (§4.9, `version`); `by === auth.uid`; `at === now`; `seq` is a number; `h` matches `/^[0-9a-z]{1,16}$/`; `toAct` is `''`, `a` or `b`; root `matches/{mid}/result` does not exist (any claim, dispute or void freezes the log); never deleted. Then one of:

- **Start marker** (root head does not exist, so nothing of it is read): `seq === 0`; NR `setup/anc/{a}/at` and NR `setup/anc/{b}/at` are numbers (the writer may add its own pick in the same update); `toAct !== ''`; `na`, `nb`, `ta` and `tb` are 0; `ws` is the later of those two times, and `pw === ws`: the first wait began with the later pick (`headAtStart(by, toAct, h, at, since)`).
- **Move** (root head exists, and none of its numbers is missing), with `T` = the type of NR `actions/{KEY(seq)}` (§4.8):
  - `seq === data.seq + 1` and `seq <= maxSeq`;
  - root `actions/{KEY(seq)}` does not exist and NR `actions/{KEY(seq)}` does, and `h === NR actions/{KEY(seq)}/h`;
  - `toAct === ''` exactly when NR `result/claim` exists with `seq` equal to this seq: a move that ends the game carries its claim;
  - a `concede` or `claimAbandon` move always ends the game: `toAct === ''`, with its claim in the same update;
  - the counters: `na` is `data.na`, one more when `a` writes; `nb` is `data.nb`, one more when `b` writes;
  - the times: while `toAct === data.toAct`, all four stay as they are. When the turn changes hands, `ws === now` and `pw === data.ws`; and if it goes to `a`, `ta === data.ta + data.ws - data.pw`, which adds `a`'s last wait, or if it goes to `b`, the same for `tb`. The wait that ends with this move is added only when the turn comes back to its player, because nobody knows its length before the server has stamped the move;
  - the rules refuse any other number, so `headAfter(before, move, at)` works all six out from the head before, for the writer (`moveUpdate()`) and for whoever reads the log (§6.6). Never give it the SDK's local copy of an unanswered update: its times are only estimates;
  - the **action budget**: the writer's new count is at most `maxActsPerPlayer`, or `T` is one of `BUDGET_FREE_ACTIONS` (a player can always concede or claim a deadline). Without it, a losing player could write harmless actions on its own turn until `maxSeq` and void the match (`maxseq`). An honest game uses about 300 in total;
  - an entry with a `due` (§4.8): `now >= due`, whoever writes it;
  - and the writer is allowed:
    1. `data.toAct === auth.uid` (the pending player), any action except `claimAbandon`, which needs 4 from the pending player too. Once their own game clock has been over for `turnGraceMs`, worked out as in 3, only `claimTimeout`: otherwise a stream of moves could keep the other player's claim out; or
    2. `T === 'concede'` (either player, any time); or
    3. `T === 'claimTimeout'`, `data.toAct` is the other player, and `now - data.at >= turnGraceMs` (nobody has moved for that long: the turn clock itself only the replay knows, §6.6 step 3), or that player's game clock has been over for that long: `(data.toAct is a ? data.ta : data.tb) + now - data.ws >= gameClockMs + turnGraceMs`; or
    4. `T === 'claimAbandon'`, whoever writes it, and **ABANDON_OK**: root `matches/{mid}/presence/{other}` has `on === false` and a numeric `at` with `now - at >= abandonMs`. A missing presence row never qualifies (the rule guards it first), and a move needs a head, so there is no abandon claim before the start marker.

### 4.8 `matches/{mid}/actions/{key}`

`{by: 'a' | 'b', a: string, at: number, h: string, due?: number}`, exactly these children. The entry of move `n` stands at `actionKey(n)`. Its key says which move it is, `by` names its writer by the seat (`meta.a` or `meta.b`), and its type is the beginning of `a`: nothing in it stands there twice, because both players download every entry.

- **Write once** (`!data.exists()`, never deleted), by a participant: NR `head/seq` is a number of at least 1 and `$key === KEY(NR head/seq)`, where `KEY(x)` = `'s' + (x < 10 ? '00000' : x < 100 ? '0000' : x < 1000 ? '000' : x < 10000 ? '00' : x < 100000 ? '0' : '') + x` (the spike's verified ternary; the generator emits it as a macro and the head rule uses it too); `by` is the writer's own seat; `at === now` (so `at === NR head/at`); `a` is a string of at most `actionMaxLen` characters that begins with `{"t":"<type>"`, with one of `ACTION_TYPES`, and holds only printable ASCII (space to `~`, the rule's class `[ -~]`): every canonical action does (§5), and a stored action then takes one byte a character; `h === NR head/h`.
- **The type of an entry** is what `a` begins with: `encodeAction` writes `t` first, and the quote after it keeps a longer name apart. Where a rule asks for a type, it asks `a.beginsWith('{"t":"concede"')` (the macro `IS_MOVE`); the clients decode `a`.
- **`due`**, a number, stands only in a `claimTimeout`. Its writer's client says there from when on it may claim the time of the player who is asked (`claimDue()` in `match/online/moves.ts`): from the deadline on when that is its own player, `turnGraceMs` later when it is the other one. The rules take the move no sooner (§4.7). They can't work that time out. But so it is the server's clock that decides: a page whose own clock is ahead is refused and tries again, where it would have ended its own player's time early, or where its opponent's replay would have found a move out of turn (§6.6 step 3). It proves nothing. Whoever leaves it out, or writes an earlier time, only goes without its help.
- The head rule makes the action and the head inseparable: either one without the other is rejected. Before the start marker no head exists, so there is no key for an action.
- The log reads as an object keyed `s000001 …`; `actionEntries()` turns it into sorted `[n, entry]` pairs. Catch-up ranges use `orderByKey().startAt(actionKey(n))`.

### 4.9 `matches/{mid}/result`

Nothing under `result` is ever edited or deleted. Every node is written once (`!data.exists()`), by a participant; only an admin writes `ruling`, and an admin may write `applied`.

**`claim`** = `{w, why, by, at, seq?, h?}`: `meta/v === PROTOCOL_VERSION`; `by === auth.uid`; `at === now`; `w` is `a` or `b`; no `void` and no `dispute`, on root or in the same update (NR); then one of:

- **Log-based** (`why` is `game`, `concede`, `afk`, `time` or `abandon`), written in the same update as the move that ended the game: `seq` is a number equal to NR `head/seq`; root `actions/{KEY(seq)}` absent and NR present; `h === NR head/h`; NR `head/toAct === ''`. With `T` = the type of NR `actions/{KEY(seq)}` (§4.8): `why === 'concede'` exactly when `T === 'concede'`, and then `w !== auth.uid`; `why === 'abandon'` exactly when `T === 'claimAbandon'`, and then `w === auth.uid` and ABANDON_OK (§4.7); `why === 'afk'` and `why === 'time'` need `T === 'claimTimeout'` and `w !==` root `head/toAct`: the player whose time is up, who was pending before the move, is never named the winner. `time` also needs that player to be the writer, who says it of themselves, or their game clock to have been over for `turnGraceMs` (§4.7, rule 3).
- **`noreveal`** (setup forfeit, no `seq` or `h`): root head absent; `w === auth.uid`; root `setup/c/{a}` and `setup/c/{b}` exist (guard both before reading their `at`); root `setup/r/{auth.uid}` exists and `setup/r/{other}` does not; `now - max(c/{a}/at, c/{b}/at) >= revealMs` (the max is a ternary).
- **`noancient`** (ranked only; setup forfeit, no `seq` or `h`): `meta.mode === 'ranked'`; root head absent; `w === auth.uid`; root `setup/r/{a}` and `setup/r/{b}` exist (guard both before reading their `at`), NR `setup/anc/{auth.uid}` exists (the claimer may pick in the same update), root `setup/anc/{other}` does not, and `now - max(r/{a}/at, r/{b}/at) >= ancientMs`. Both secrets are out by then, so in a ranked game a free way out would be a way to dodge a bad hand.

**`ok/{uid}`** = a number, `=== now`: `auth.uid === $uid`; root `claim` exists and `claim.by !== $uid`.

**`dispute/{uid}`** = `{seq, why, at, v}`: `auth.uid === $uid`; no `void`, on root or in the same update; no `ruling` on root (a late second dispute would change nothing and only bring a settled match back onto the admins' list); the claim, if one exists, is not final on root (FINAL below); `seq` is an integer `0 … maxSeq`; `why` is one of `DISPUTE_WHYS` (length ≤ `DISPUTE_WHY_MAX_LEN`); `at === now`; `v === meta/v`, the version that its writer replayed the match with, which may be missing only in a match of another version than `PROTOCOL_VERSION` (version 8 didn't write it). Without it, an app of an older version that a player still has open somewhere would end that player's games of this version: it replays them by other rules and finds a mismatch in every one. A dispute ends the match as no contest. It is never rate-limited, in either mode: an honest player who could not dispute would have to watch a false claim become final. **In a ranked match** it brings its record and counts against both players (§4.13): NR `mod/disputes/{mid}_{auth.uid}` exists and, if root has no dispute yet, NR `rk/dz/{a}/m`, `rk/dz/{b}/m`, `rk/pz/{a}/{b}` and `rk/pz/{b}/{a}` are all `$mid`.

**`void`** = `{why, by, at}`: `by === auth.uid`; `at === now`; no `claim` and no `dispute`, on root or in the same update; then one of:

- `noshow`: NR `setup/c/{auth.uid}` exists (the voider may commit in the same update), root `setup/c/{other}` does not, and `now - meta/at >= noShowMs`;
- `noancient` (casual only: `meta.mode !== 'ranked'`; in a ranked match it is the claim above): root `setup/r/{a}` and `setup/r/{b}` exist (guard both before reading their `at`), NR `setup/anc/{auth.uid}` exists, root `setup/anc/{other}` does not, and `now - max(r/{a}/at, r/{b}/at) >= ancientMs`;
- `stale`: `now - meta/at >= staleMatchMs`;
- `maxseq`: root `head` exists and `head/seq >= maxSeq`;
- `version`: `meta/v` is not `PROTOCOL_VERSION`. The match began under another version of the rules, and nobody can play it on under these: its moves, its times and what a head needs are others. So the rules take no move and no claim in it any more, which nobody could check, and without this way out it would hold both players for a day. It counts for nobody, and there is nothing to rule on. A claim that was made before the rules changed stands: it can be agreed to, disputed and applied as always.

In short, a claim or a void is written only while the result has no claim, void or dispute, counting the same update; a dispute only while it has no void, counting the same update, no final claim and no ruling.

**FINAL** (the dispute rule reads it on root, `applied` on NR; clients use `matchOutcome()`, which mirrors it). With `C` = the claim and `O` = the other participant of `C.by`: a claim exists, no dispute exists, and one of:

1. `C.why` is one of `FINAL_AT_ONCE_WHYS`: `abandon`, `noreveal` and `noancient`, whose truth the rules checked themselves, or `concede`, which can only hurt the player who wrote it;
2. `ok/{O}` exists;
3. `C.at` is a number and `now - C.at >= disputeWindowMs`.

**What is final stays final.** Each of the three is write-once or grows with `now`, and a dispute is written only while FINAL is false, so whichever comes first decides for good. Presence plays no part any more: in version 1 the loser, who controls it, could reopen a final claim by announcing its match presence again. Three minutes let an honest player who was briefly offline come back, replay the game and dispute. Against a player who stays away longer a cheat has nothing to gain from a longer window: it could have claimed `abandon` instead.

**`applied`** = `{w, da, db, by, at}` (ranked only): this match has changed the ratings. `meta.mode === 'ranked'`; a participant or an `ADMIN`; `by === auth.uid`; `at === now`; and

- it is decided: NR `ruling/w` is a string other than `''` (**RULED**), or FINAL holds on the NR result, so the loser's `ok` may come in the same update;
- `w` is NR `ruling/w` if RULED, else NR `claim/w`;
- `da` and `db` are the changes before the floor: both `0` if `meta.pl`; else `da` is `meta.sa` if `w === a` and `0 - meta.sb` if not, and `db` is `meta.sb` if `w === b` and `0 - meta.sa` if not;
- everything else of the apply is in the same update: for both players `x` (with `y` the other one) NR `ratings/{x}/m`, `rk/pair/{x}/{y}/m` and `wallet/{x}/m` are `$mid` and NR `history/{x}/{mid}` exists; and for both the board is true: NR `ratings/{x}/g < config/elo/place`, or `RBAN(x)`, or NR `lb/{season}/{x}/r` equals NR `ratings/{x}/r`, with `season` = `config/season/k`.

Each of those rows demands in turn that `applied` is new in this update (§4.12). So the apply exists only whole, only once and only with these values.

**`ruling`** = `{w, by, at, note?, log}` (ranked only): an admin's decision on a no contest. `ADMIN`; `meta.mode === 'ranked'`; root `result/dispute` exists, or root `head` exists and root `result/void/why` is `maxseq` or `stale`; `by === auth.uid`; `at === now`; `w` is `''` (the no contest stands), `a` or `b`, and only `''` when the admin is `a` or `b` itself, and then only when root has no `result/dispute/{auth.uid}`: it names no winner of its own match and rules on no dispute it raised itself, but can still close the other player's dispute or a void, since the owner may be the only admin; `note` is at most `RULING_NOTE_MAX_LEN` characters; and `log` is **linked**: a push id that names no entry on root, while NR `mod/log/{log}` has `by === auth.uid`, `act === 'ruling'`, `tgt === $mid` and the same `w` (SOCIAL.md).

### 4.10 Reads

Signed in means any user, guests included. A single read is one key, never the list above it.

- `presence/{uid}`: signed in. `presence` itself: only the online query of §4.1.
- `mm/q` and `mm/r`: only the query of §4.2, with `n ≤ QUEUE_QUERY_MAX` and `n ≤ RANKED_QUEUE_QUERY_MAX`; the single entry: the owner.
- `active/{uid}`, `rk/pend/{uid}`: the owner.
- `chal`: only a player's query for the challenges to themselves (§4.20), with `n ≤ CHALLENGES_QUERY_MAX`; the single row: the challenger.
- `matches/{mid}` and everything under it: the two participants, and admins, who replay disputed games.
- `usernames/{key}`, `profiles/{uid}`, `ratings/{uid}`, `wallet/{uid}`: signed in, single reads. Either player needs both players' rows to build an apply.
- `ach/{uid}`: signed in, the whole node of one player. `shop/{uid}`: the owner.
- `cup/{k}/s`: signed in, as `orderByChild('p').limitToLast(n)`, `n ≤ CUP_QUERY_MAX` (50) (`.indexOn: ["p"]`), and single rows. `cup/{k}/top` and `cup/{k}/n`, how many have signed up: signed in. `cup/{k}/in/{uid}`: the owner, so nobody can look up who has.
- `em/{ekey}`: only the account that claimed it, so nobody can probe for addresses.
- `history/{uid}`: signed in, as `orderByChild('at').limitToLast(n)`, `n ≤ HISTORY_QUERY_MAX` (50) (`.indexOn: ["at"]`), and single rows.
- `lb/{season}`: signed in, as `orderByChild('r').limitToLast(n)`, `n ≤ LB_QUERY_MAX` (100) (`.indexOn: ["r"]`). The highest rating comes last.
- `rk/pp/{x}/{y}`: the two players. `rk/pair/{x}/{y}` and `rk/pz/{x}/{y}`: the two players and admins (who need the pair counts to apply a game they ruled). `rk/dz/{uid}`: the owner and admins.
- `mod/disputes`: admins, as `orderByChild('at').limitToLast(n)`, `n ≤ DISPUTES_QUERY_MAX` (100), with or without `endAt` (the Disputes tab pages back with `endAt(at, key)`) (`.indexOn: ["at"]`); a single record also by the player who wrote it.
- `config`: everyone, signed in or not. `admins/{uid}` and `mods/{uid}`: that user; admins also read `mods`.
- Chat, friends, moderation and premium: SOCIAL.md.
- Everything else: denied.

### 4.11 Accounts: `usernames/{key}`, `profiles/{uid}`, `em/{ekey}`

The rules know who is asking from the token and a few nodes. They use these names, here and in SOCIAL.md:

| Name | Meaning |
|---|---|
| `ACCOUNT` | `auth.token.firebase.sign_in_provider === 'password'`: an email account, never a guest |
| `VERIFIED` | `auth.token.email_verified === true` |
| `EKEY` | `emailKey()` of `auth.token.email`, as a rules expression |
| `POSTER` | `ACCOUNT`, `VERIFIED`, and root `em/{EKEY} === auth.uid`: may play ranked, post in chat and write to friends |
| `ADMIN`, `STAFF` | root `admins/{auth.uid} === true`; that or root `mods/{auth.uid} === true` |
| `RBAN(x)` | root `mod/rb/{x}/until` is a number `> now`: `x` is banned from ranked (SOCIAL.md) |
| `PREMIUM` | root `premium/{auth.uid}/until` is a number `> now`: the writer has premium, and may type to its opponent (SOCIAL.md §4.12) |
| `DAY` | `(now - now % 86400000) / 86400000`, the client's `utcDay(serverNow())` |

**`usernames/{key}`** = the owner's uid, or `-` (`USERNAME_RESERVED`) for a name nobody may have.

- **Claim, once:** `ACCOUNT`; `!data.exists()`; the value is `auth.uid`; `$key` has the username key format and does not begin with `guest`; NR `profiles/{auth.uid}/k === $key`; root `profiles/{auth.uid}` does not exist, so an account has one username and keeps it.
- Never edited or deleted by a client. The reserved names are written before the launch (§4.14); releasing a name is console work.

**`profiles/{uid}`** = `{n, k, at, i?, s?}`: the username as typed, its key, when it was claimed, the picture and the card back. A guest's picture is in its presence row only; `claimUsernameUpdate()` takes it into the profile.

- **Create:** `auth.uid === $uid`; `ACCOUNT`; `n` has the username format and folds to `k`; NR `usernames/{k} === $uid`; `at === now`. Both nodes come in one update, `claimUsernameUpdate()`.
- **Afterwards** `n`, `k` and `at` never change. The owner may write `i`, then shows it in presence too (§4.1), and `s`, the card back (§4.16).
- **Write presence with the new name only after the claim has succeeded** (§4.1).
- An account may choose its username before it verifies its email.
- **The sign-in belongs to the browser.** When one tab signs in or out, the player of every other tab changes with it, and so does the user of their open connections. A page whose player was changed goes offline before the database uses the new token, so that everything it has armed fires as the old player, and loads again (`src/net/auth.ts`, `playerChanged`). For that, `ensureGuest()` comes before anything that uses the database.
- Nobody may delete a profile that a pending ranked match still needs: the apply reads both names, so it would be refused for good (a rule for whoever runs the console).

**`em/{ekey}`** = uid: which account holds an inbox. One inbox has one account, so spare addresses of one mailbox don't make spare players.

- **Claim, once:** `ACCOUNT`; `VERIFIED`; `!data.exists()`; the value is `auth.uid`; the token's address, lowercased, is a plain one (§2); `$ekey === EKEY`. `inboxClaimUpdate(uid, email)` refuses an address the rules would refuse. Never deleted by a client.
- A refusal means that the address has a character we can't use, or that another Scape account holds the inbox.

**Tokens,** for clients and for whoever writes rules:

- A token carries `email_verified` from the moment it was issued. After the player has verified, call `user.reload()` and then `getIdToken(true)`, and go by the token's claim, not by `user.emailVerified`. The open connection uses the new token at once.
- Before another user signs in or this one signs out, take everything back: presence off, the queue entry deleted, both `onDisconnect` writes cancelled. Afterwards they would fire as the new user and be refused (fact 3), and the old player would stay online for good. A guest who becomes an account keeps its uid and needs none of this.
- No rule for a delete or for an `onDisconnect` write may look at the provider or at `email_verified`: a token that changes while the write is armed must not make it fail when it fires.

### 4.12 Ranked play: `mm/r`, `ratings`, `history`, `lb`, `wallet`, `rk`

**`mm/r/{uid}`** = `{at, v, r, claim?}`: the ranked queue. It works like `mm/q` (§4.2), with these differences:

- **Join** also needs: `POSTER`; `config/flags/ranked === true`; no root `rk/pend/{uid}`; `r` is a number equal to root `ratings/{uid}/r`, so the ratings row comes first; the daily cap is not reached (root `ratings/{uid}/dd !== DAY`, or its `dn < config/limits/rankedPerDay`); root `rk/dz/{uid}/n` is absent or `< config/limits/maxOpenDisputes`; not `RBAN($uid)`; no NR `rk/wt/{uid}`: a join deletes a ticket that was left open, in the same update. A challenge to a friend goes as in §4.2: no NR `chal/{uid}`.
- **Leave**, **stale delete**, **too-old delete** and the query: the same.
- **Claim slot:** the same, with NR `meta/mode === 'ranked'`.

`r` lets every client work out who is within `maxGap` of whom. A queued player has no pending ranked match, so only an admin who applies a ruled game can make it stale. That does no harm: pairing checks the ratings themselves (§4.4).

**`ratings/{uid}`** = `{r, g, w, l, st, bs, best, dd, dn, at, m?}`: rating, ranked games, wins, losses, streak (wins count up from 1, losses down from -1), best winning streak, best rating, the UTC day of the last applied game and how many were applied that day, and that game's match.

- **First row:** `auth.uid === $uid`; `POSTER`; root `profiles/{uid}/n` is a string; `r === config/elo/start`; `best === r`; every other number `0`; no `m`; `at === now`.
- **Apply:** a row exists; `m` is a ranked match `$uid` played in, whose `applied` is new in this update (root absent, NR present). With `D` = NR `applied/da` if `$uid` is `a`, else `db`, and *won* = NR `applied/w === $uid`: `r` is `data.r + D`, but not below `config/elo/floor`; `g` one more; `w` or `l` one more; `st` one step on, or back to `1` or `-1` when the streak turns; `bs` and `best` the larger of old and new; `dd === DAY`; `dn` one more if `data.dd === DAY`, else `1`; `at === now`. `newRatingRow(old, delta, won, floor, day)` computes it, with `delta` from `applyDeltas(meta, w)`.
- **A placement game against Willow, played to its end** (N20.10): `auth.uid === $uid`; `POSTER`; not `RBAN($uid)`; `data.g < config/elo/place`; root `rk/wt/{uid}` exists and NR doesn't (the ticket goes in the same update); `g` one more; `r`, `w`, `l`, `st`, `bs` and `best` unchanged; `dd === DAY`; `dn` one more if `data.dd === DAY`, else `1`; `at === now`; no `m`, so the row names no match and the cup has nothing to take (§4.17). `willowPlacementUpdate(uid, old, day, ts, {place, board})` writes it, and the board row when the game places. `g − w − l` is the number of such games.
- Never deleted.

**`history/{uid}/{mid}`** = `{o, n, w, d, r, why, at}`: one applied game, as `$uid` saw it. Written once, only with that match's new `applied`: `o` is the opponent, `n` root `profiles/{o}/n`, `w` whether `$uid` won, `r` NR `ratings/{uid}/r`, `d` the real change (NR minus root `ratings/{uid}/r`, so the floor and placement show), `why` the claim's reason or `ruled` (`HISTORY_WHYS`), `at === now`.

**`lb/{season}/{uid}`** = `{r, n}`: the board. Anyone signed in may write a row, but only the exact truth: `$season === config/season/k`; NR `ratings/{uid}/g >= config/elo/place`; `r === NR ratings/{uid}/r`; `n === root profiles/{uid}/n`; not `RBAN($uid)`. In practice the apply writes it; a player may put its own row right after an edit in the console. Never deleted by a client.

**`wallet/{uid}`** = `{sp, fw, m}`: SP, the UTC day of the last ranked win, and the last applied match. Only with that match's new `applied`: `sp` is the old `sp` (or 0) `+ config/sp/game`, and `+ config/sp/firstWin` for a win when the old `fw !== DAY`; `fw` is `DAY` after a win, else unchanged (or 0). `newWalletRow(old, won, day, sp, mid)` computes it. No wallet has to be created beforehand. One that was damaged in the console stops every apply of that player until it is repaired.

**`rk/pend/{uid}`** = mid: the ranked match that is not settled yet. `active` goes as soon as a match has a result; this lock stays until the ratings are right, so a player meets the next opponent with its true rating, and the loser has a reason to apply.

- **Set:** only in the ranked pairing update, for both players, as `active` (§4.3) with NR `meta/mode === 'ranked'`.
- **Clear (delete only):** the owner, the other player of `data.val()` or an admin, once NR `result/applied`, `result/void` or `result/dispute` of that match exists, or when its root `meta` does not.
- **A delete that changes nothing** is allowed to anyone signed in, as in §4.3.

**`rk/pp/{x}/{y}`** = `{d, n, m}`: the ranked pairings of `x` with `y` on day `d`, the last in match `m`. Written only in the ranked pairing update, in both directions: `m` is the match created in this update, between `$x` and `$y`; `d === DAY`; `n` one more if `data.d === DAY`, else `1`; `n <= config/limits/pairingsPerDay`. It stops a player from pairing with the same opponent all day and never showing up.

**`rk/pair/{x}/{y}`** = `{d, n, m}`: the same for **applied games**, written only by the apply, in both directions; pairing needs it below `config/limits/pairPerDay` (§4.4). Counted at the apply, a void or a dispute costs nobody a game. `newPairRow(old, day, mid)` computes both kinds.

**`rk/dz/{uid}`** = `{n, m, log?}`: how many disputed ranked games of `uid` wait for a ruling; `m` is the last.

- **One more, for both players,** in the first dispute of a ranked match, as a whole new row `{n, m}` without `log`: `m` is that match, `$uid` played in it, root has no dispute of it, NR has the writer's, the writer played in it, and `n === data.n + 1` (`1` if there was none). The writer can't read its opponent's count, so `rankedDisputeUpdate()` writes `n` as `increment(1)` (fact 11).
- **An admin** may set another player's count to any `n >= 0` with a linked log entry (`act` `dz`, `tgt` the uid, the same `n`). Its own only in the update that rules on a disputed match of its own (§4.9), so never on a dispute it raised itself, and `m` names that match: exactly one lower, and `0`, or no row, stays `0`; `rulingUpdate()` writes it so. The player can never lower it.

**`rk/pz/{x}/{y}`** = the mid of a disputed match: these two can't meet in ranked until it has been ruled. Written in both directions by the first dispute, under the same conditions as `rk/dz`, if there is none. Deleted only by an admin, when NR has that match's `ruling`.

**`rk/wt/{uid}`** = `{at}`: a placement game against Willow (N20.10; the owner, 24 Dec 2026: "you may play willow for your first 10 ranking matches if no opponents are available"). The game itself is local: the database sees only the ticket and the count, so the count is the player's word (§10).

- **Made** by `auth.uid === $uid`, as `POSTER`, in the update that ends its ranked search (`willowTicketUpdate(uid, ts)`): `!data.exists()`; `config/flags/ranked === true`; not `RBAN($uid)`; root `ratings/{uid}/g` a number below `config/elo/place`; root `mm/r/{uid}` exists without a `claim`, and NR has no `mm/r/{uid}`; no root `active/{uid}` and no root `rk/pend/{uid}`; the daily cap not reached (as for the join); `at === now`.
- **Deleted** by its owner at any time: with the count (`ratings`, above), when the game doesn't count (left, conceded), or with its next ranked join.
- Read by its owner.

### 4.13 Disputes, their records and rulings: `mod/disputes/{mid}_{uid}`

A dispute (§4.9) stops the match. Its **record** puts it on the admins' list.

**The record** = `{m, u, k, why, seq, at}`: match, disputer, the match's mode, and the dispute's own reason and seq. Written once: `$k === m + '_' + auth.uid`; `u === auth.uid`, a participant of `m`; `k === meta.mode`; NR `matches/{m}/result/dispute/{u}` exists; `why`, `seq` and `at` as in the dispute. It holds nothing that could fail on its own, so it can never stop a dispute. A new record must come without `rv`: the player writes the record, and could otherwise bring a forged review along (fact 15). Then:

- **Ranked:** in the same update as the dispute, which requires it (§4.9): `rankedDisputeUpdate()`. Its `first` says that the match has no dispute yet; only then does it count and mark both players. If both dispute at the same moment, the later one is refused: read the result again and send it with `first: false`.
- **Casual:** afterwards, best effort, `disputeRecordUpdate()`, and only if an account is involved (the writer is an `ACCOUNT`, or root `profiles/{the opponent}/n` is a string), so that guests can't fill the list. It needs a fresh `rate/{uid}/disp` stamp for this match (SOCIAL.md; `config/limits/dispMs`, `dispDay`). The dispute itself stays free and unlimited.

**`x`** = `{v, hp?, hx?, d?, ua?, cv?}`, the diagnostics: the disputer, once, after the record, best effort: protocol version, its digests before and after `seq`, what it found, its user agent and its build, each within the lengths of §3. `v` is required, so it is always an object (fact 15).

**`rv`** = `{by, r, at, note?, log}`, the review: an admin, once; `r` is one of `DISPUTE_REVIEWS`; `log` is linked (`act` `review`, `tgt` the record's key). A casual dispute gets nothing more.

**A ranked dispute counts against both players.** Both get one more in `rk/dz`, and the pair gets its `rk/pz` marker. At `config/limits/maxOpenDisputes` waiting games a player can't join the ranked queue until an admin has reviewed. If only the disputer were counted, one spare account could pause any opponent by playing illegal moves at it, because an honest client disputes by itself.

**The ruling.** After replaying the match an admin writes `rulingUpdate()`: the `ruling` (§4.9); for a disputed match both `rk/dz` counts one lower, each with its own log entry, and both `rk/pz` markers gone; and, if it wants, the reviews. If the ruling names a winner, the rating change must follow, in the same update (`apply`) or at once in the next one with `applyUpdate()`: no player's client will do it, because their `rk/pend` locks went with the dispute. A `maxseq` or `stale` void of a ranked match that had started can be ruled the same way; it counted nothing and marked nobody, so there is nothing to undo.

### 4.14 `/config`, `admins` and `mods`

**`config`** holds what the owner can change without a release: caps, prices, the Elo table, chat limits and switches. `willow/tools/config/lib/config.mjs` has the values, `node tools/config/build.mjs` writes them to `config.prod.json` and `config.test.json`, and every test namespace needs the test values.

<!-- contract-config:begin -->
| Key | Value | Test value | Used by | Meaning |
|---|---|---|---|---|
| `version/engine` | 11 | 11 | clients | The `PROTOCOL_VERSION` a client must have. An older page says "Reload to update". |
| `season/k` | S1 | S1 | rules, clients | The current season's key: `lb/{season}`. |
| `season/name` | Season 1 | Season 1 | clients | Its name. |
| `season/start` | 0 | 0 | clients | When it began, in ms; 0 means from the start. |
| `flags/ranked` | true | true | rules, clients | Ranked is open: joining the queue and pairing. Matches under way go on. |
| `flags/chat` | true | true | rules, clients | The lobby chat accepts posts. |
| `flags/dm` | true | true | rules, clients | Friends can write to each other. |
| `flags/chatRead` | all | all | rules, clients | Who may read the lobby chat (`CHAT_READ_MODES`). |
| `flags/challenge` | true | true | rules, clients | Friends can challenge each other, and accept (§4.20). |
| `elo/start` | 1200 | 1200 | rules, clients | The first rating. |
| `elo/floor` | 100 | 100 | rules, clients | No rating falls below it. Never change it during a season. |
| `elo/place` | 10 | 2 | rules, clients | Placement games: while either player has fewer ranked games, neither rating moves. It also takes this many to be on the board. Never change it during a season. |
| `elo/K` | 32 | 32 | nothing | The K-factor the rows were made with; informational. |
| `limits/maxGap` | 400 | 400 | rules, clients | Largest rating difference of a ranked pairing. |
| `limits/rankedPerDay` | 20 | 4 | rules, clients | Applied ranked games per player and UTC day. |
| `limits/pairPerDay` | 3 | 2 | rules, clients | Applied ranked games per pair of players and UTC day. |
| `limits/pairingsPerDay` | 6 | 3 | rules, clients | Ranked pairings per pair of players and UTC day. |
| `limits/maxOpenDisputes` | 3 | 3 | rules, clients | This many disputed ranked games waiting for a ruling pause a player's ranked play. |
| `limits/chatMs` | 2000 | 300 | rules, clients | Lobby chat: ms between two posts of one account. |
| `limits/chatDay` | 200 | 4 | rules, clients | Lobby chat: posts per account and UTC day. |
| `limits/chatMaxLen` | 280 | 280 | rules, clients | Lobby chat: longest post. |
| `limits/chatMinAgeMs` | 0 | 0 | rules, clients | Lobby chat: how long an account must have had its username. |
| `limits/lobbyGapMs` | 250 | 100 | rules, clients | Lobby chat: ms between any two posts. |
| `limits/lobbySoftDay` | 1000 | 6 | rules, clients | Lobby chat: posts of one UTC day after which slow mode starts. |
| `limits/lobbySlowGapMs` | 60000 | 1000 | rules, clients | Lobby chat: ms between any two posts in slow mode. |
| `limits/dmMs` | 2000 | 300 | rules, clients | Direct messages: ms between two of one account. |
| `limits/dmDay` | 300 | 4 | rules, clients | Direct messages per account and UTC day. |
| `limits/dmMaxLen` | 280 | 280 | rules, clients | Longest direct message. |
| `limits/dmnMs` | 0 | 300 | rules, clients | New chats with players who aren't friends: ms between two (SOCIAL.md §4.5). |
| `limits/dmnDay` | 20 | 3 | rules, clients | New chats with players who aren't friends, per account and UTC day. |
| `limits/mchatMs` | 1000 | 300 | rules, clients | Match chat: ms between two messages of one player. |
| `limits/mchatDay` | 500 | 4 | rules, clients | Match chat: messages per player and UTC day. |
| `limits/mchatMaxLen` | 140 | 140 | rules, clients | Match chat: longest message. |
| `limits/mchatOpenMs` | 21600000 | 5000 | rules, clients | Match chat: open this long after `meta.at`. |
| `limits/frMs` | 10000 | 300 | rules, clients | Friend requests: ms between two. |
| `limits/frDay` | 20 | 3 | rules, clients | Friend requests per UTC day. |
| `limits/repMs` | 30000 | 300 | rules, clients | Reports: ms between two. |
| `limits/repDay` | 20 | 3 | rules, clients | Reports per UTC day. |
| `limits/blkMs` | 1000 | 300 | rules, clients | Blocks: ms between two. |
| `limits/blkDay` | 30 | 3 | rules, clients | Blocks per UTC day. |
| `limits/dispMs` | 600000 | 300 | rules, clients | Records of casual disputes: ms between two. |
| `limits/dispDay` | 20 | 3 | rules, clients | Records of casual disputes per UTC day. |
| `limits/chalMs` | 5000 | 300 | rules, clients | Challenges to friends: ms between two. |
| `limits/chalDay` | 100 | 5 | rules, clients | Challenges to friends per UTC day. |
| `limits/chalAgainMs` | 30000 | 1000 | rules, clients | Challenges to friends: ms between two to the same friend. |
| `sp/game` | 10 | 10 | rules, clients | SP for an applied ranked game, won or lost. |
| `sp/firstWin` | 30 | 30 | rules, clients | SP on top for the first ranked win of the UTC day. |
| `shop/bone` | 200 | 200 | rules, clients | What the card back color "bone" costs, in SP (§4.16). |
| `shop/ink` | 200 | 200 | rules, clients | What the card back color "ink" costs, in SP. |
| `cup/win` | 3 | 3 | rules, clients | Points for a win in the Saturday Cup (§4.17). |
| `cup/run` | 4 | 4 | rules, clients | Points for a win from the third in a row on. |
| `cup/loss` | 1 | 1 | rules, clients | Points for a loss that was played to its end. |
<!-- contract-config:end -->

- **`elo/rows`**, the Elo table: 33 rows `r00` … `r32`, each `{lo, hi, g}`. With `k` from -16 to 16, row `r{k + 16}` holds every difference `D` (the winner's rating minus the loser's) with `25k - 12 <= D < 25k + 13`; the first and last row are open to ±1,000,000,000. The winner gains `g = round(32 × (1 - 1 / (1 + 10^(-25k / 400))))`: 16 between equals, 29 for the greatest upset, 3 for the surest win. What one side gains by winning and the other by winning always add up to 32. `eloRows(K)` of `elo.ts` makes the table; `stakeFor(rows, d)` and `rankedStakes(rows, ra, rb)` look it up. It is read at pairing only (§4.4), so it can change at any time.
- **`titles`**, rating bands for clients; no rule reads them: Novice 0, Apprentice 1100, Adept 1250, Expert 1400, Master 1600, Grand Master 1800. A player in placement is "Provisional" instead. `RANK_TITLES` is the copy a client falls back on.
- **`cups/{k}`**, the calendar of the Saturday Cup: `{from, to, end}`, server times. `k` is the UTC day on which its hours begin (`CUP_KEY_RE`, `isCupKey(v)`), for example `2026-12-26`. `from` and `to` bound when a game has to be paired, `end`, an hour later, when its points can be handed in (§4.17). `from` to `to` must lie inside one UTC day, because the daily caps count per UTC day. `tools/config/cups.mjs` writes the next weeks; a week can be moved or left out there. The files of `tools/config` have none: without a calendar there is no cup.
- **Lengths** (`chatMaxLen`, `dmMaxLen`, `mchatMaxLen`, and the fixed ones of §3) count UTF-16 units in the rules exactly as JavaScript's `text.length` does, so a client can count with that.
- **What is missing closes its feature.** A rule that compares with a missing value denies (fact 4). Clients check first and say "unavailable", never an error.
- **Write:** an admin may write `flags/ranked`, `flags/chat`, `flags/dm` and `flags/challenge` (booleans) and `flags/chatRead` (one of `CHAT_READ_MODES`), never delete them. `configFlagUpdate()` adds the log entry (`act` `flag`); the rules check that the entry tells the truth but can't demand it, because a flag has no room for its id. An admin also writes `news/{slot}` (below). Everything else is written from the console or a tool.
- **News (`news/{n0..n4}`, all optional):** what the lobby's banner says: `t` the title (at most `NEWS_TITLE_MAX`), `b` the text (at most `NEWS_TEXT_MAX`), `go?` a place inside the game it leads to (`NEWS_PLACES`; never an address), shown from `from` until `end` by the server's time, and `log`, the id of the write's own `mod/log` entry (`act` `news`, `tgt` the slot, the same `t` and `end`). Admins only, through `newsUpdate()`; here the rules do demand the entry. Nobody deletes a slot: taking a piece down is writing it with an `end` that has passed, and an old one stays until its slot is used again. Clients hide what is outside its time, show at most five, and treat a malformed slot as empty (`src/net/news.ts`). News travels with `/config`, so it costs no read of its own.
- **Read:** everyone.

**`admins/{uid}`** and **`mods/{uid}`** = `true`. **No rule lets any client write them**, admins included: only the owner does, in the console.

**Before the launch, once, in this order** (OPERATIONS.md, "The first start"): the rules; `/config` (`config.prod.json`); `seed.json`, one multi-path update from the root with the reserved usernames and the lobby chat's first head; only then the Email/Password provider, which stays off until here, because only an account can claim a username and every reserved name must be in place first; the owner's account; the owner's uid in `/admins`. Never apply `seed.json` again: `chat/g/h` counts every post there ever was and must not go back. Setting all of `/config` again also resets the switches.

### 4.15 Achievements: `ach/{uid}`

**`ach/{uid}/{id}`** = its proof: a match id where one match shows it, a cup's key where that cup does, else the server's time. One row for each thing the player has unlocked (`ACHIEVEMENT_IDS`), written once by the account itself, never changed, never deleted by a client.

- **Write:** `auth.uid === $uid`; `ACCOUNT` (the email need not be verified); `!data.exists()`; and one of these:
  - **By the ratings,** value `now`: root `ratings/{uid}` has what `RATED_ACHIEVEMENTS` asks for: `first` `w + l >= 1`; `win1`, `win10` and `win50` `w >= 1`, `10` and `50`; `run3` and `run5` `bs >= 3` and `5`; `settled` `w + l >= config/elo/place`; `expert` and `master` `best >= 1400` and `1600`.
    `w + l` counts the games against real opponents: placement games against Willow count in `g` only, and earn no achievement about ranked games (the owner, 24 Dec 2026). `ratedCount(row, f)` reads the number a rated achievement asks for.
  - **By the days,** value `now`: `nights`, with root `ach/{uid}/days/n >= NIGHTS_NEEDED`.
  - **By a match,** the value is its id (§2, checked before it becomes a part of a path). `first`: `$uid` is one of its players and it has a `result/claim`. The others ask for root `history/{uid}/{mid}/w === true`, so for a ranked win that has been applied, and: `giant` for `d >= GIANT_GAIN`; an Ancient's id for `setup/anc/{uid}/d === $id`, the Ancient the game began with; `imagine` for `why === 'game'`, a game begun with Field of Imagination, and an own `useAncient` as the action at `claim/seq`, because the fifth use ends the game in that move. An Ancient taken later, after a Grow, doesn't count.
  - **By a cup,** the value is its key (`CUP_KEY_RE`, also checked first). `bronze`, `silver` and `gold`: root `cup/{k}/s/{uid}/p` is at least 6, 12 and 20 (`CUP_BADGES`). `champion`: root `cup/{k}/top/u === $uid` with `p >= CUP_CROWN_MIN`, and `now > config/cups/{k}/end`.
  - **By the player's word,** value `now`: `REPORTED_ACHIEVEMENTS`. They are about any game, also against Willow, and the database never sees the board. A script can write all seven at once, so they may unlock looks and nothing else.
- The match must still be in the database, which it is for at least 14 days (OPERATIONS.md, "Pruning").
- The rows repeat what `ratings` shows for three reasons: the date, one simple place to look for what is unlocked, and a season that starts the counters again.

**`ach/{uid}/days`** = `{n, d}`: UTC days with a ranked win so far, and the last of them. The account adds one for each new day: `d === root wallet/{uid}/fw`, later than the stored `d` (or than 0), and `n === data.n + 1` (or `1`). Never deleted.

Guests have no rows. Their client keeps what they unlock on the device (§9) and hands it in once there is an account.

**The client** (`src/net/achievementRows.ts`, one for each page) reads `ach/{me}` once, then listens to `ratings/{me}` and `wallet/{me}`, hears of the cup from `src/net/cup.ts` (§4.17) and, one second after a change, writes the rows that are proven and not there. One `set()` each, so that one refusal holds up nothing else, and one try each until the page is loaded again. The proofs of a match are looked up for the last applied one only (`ratings/{me}/m`), and only while one of those rows is missing. What happens in a game is watched by `src/match/observe.ts`, against Willow and online alike.

### 4.16 Card backs and the shop: `profiles/{uid}/s`, `setup/c/{uid}/k`, `shop/{uid}`

A player can make a card back of its own (§2). `SKIN_LOCKS` lists the parts that are not everybody's, each with what opens it: all of these rows of `ach/{uid}` (§4.15), or one item of the shop. `locksOf(skin)` gives the locks on the parts that a card back uses; a color counts as ground, as pattern and as frame (`SKIN_PLACES`).

<!-- contract-skins:begin -->
| Part | What it is | Opens with |
|---|---|---|
| pattern `3` | Dots | `ritual` |
| pattern `4` | Waves | `teacher` |
| pattern `6` | Zigzag | `run5` |
| pattern `7` | Rings | `times` |
| pattern `9` | Stars | `run3` |
| color `2` | Violet | `imagine` |
| color `8` | Moss | `settled` |
| color `a` | Gold | `expert` |
| color `g` | Bone | `shop/{uid}/bone` |
| color `h` | Ink | `shop/{uid}/ink` |
| emblem `1` | Leaf | `first` |
| emblem `3` | Bug | `willow` |
| emblem `5` | Wing | `above` |
| emblem `7` | Eye | `nest_of_swarm`, `misty_isle`, `smoldering_volcano`, `cavern_of_the_see`, `field_of_imagination` |
| emblem `a` | Flame | `giant` |
| emblem `b` | Drop | `thread` |
| emblem `c` | Moon | `nights` |
| emblem `d` | Gem | `master` |
| emblem `e` | Crown | `champion` |
<!-- contract-skins:end -->

- **The check** is the same in the profile and in a match: the format, and every row that `locksOf()` of this card back asks for, in root `ach/{$uid}` or root `shop/{$uid}`, so a row that comes in the same update is too late. Those rows never go away, so a card back that was allowed stays allowed. A guest has no rows: free parts only.
- **In the profile,** `s`: the owner writes, changes and deletes it at will.
- **In a match,** `k` comes with the commit (§4.5) or not at all, so it can't change under way, and it need not equal the profile's `s`. The opponent's client draws it on that player's hand. It is looks only: no part of the start state, of the log or of any digest. A client draws the game's own back for one that is missing or that it doesn't know, and sends a commit that was refused with a `k` once more without it, because looks must never cost a match.

**`shop/{uid}/{item}`** = the price paid: what SP buy (`SHOP_ITEMS`), once each.

- **Write:** `auth.uid === $uid`; `ACCOUNT`; `!data.exists()`; `$item` is one of `SHOP_ITEMS`; the value is a number and equals `config/shop/{item}`; and all items together, NR, cost at most root `wallet/{uid}/sp`. Never changed or deleted by a client. An item without a price is not for sale.
- **The wallet stays as it is:** its `sp` is everything the player ever earned, and what is left to spend is that minus the sum of `shop/{uid}`. So a purchase can't get in the way of an apply (§4.12), and a price that changes later changes no purchase.

**The client.** `src/net/account.ts` has the player's card back: the profile's `s`, or this browser's copy (§9) for a guest and wherever the database doesn't answer. What it sends into a match leaves out one that asks for rows while there is no account with them, and the lobby's maker says so. A card back that a guest made goes into the profile of the account they make, once `ach/{me}` has the rows it asks for (`handInSkin()`, called by the writer of those rows, §4.15); it never takes the place of one that the account has. `src/net/shop.ts`, one for each page, listens to `wallet/{me}` and `shop/{me}` as soon as there is an account, and gives every screen the SP that are left.

### 4.17 The Saturday Cup: `cup/{k}`

Every ranked game that is paired in a cup's hours (`config/cups/{k}`, §4.14) brings points. Nothing runs on a server: after a game was applied (§4.12), each player's own page hands it in, and the rules prove every part of it.

**`cup/{k}/s/{uid}`** = `{n, p, w, l, g, at}`: the username, the points, games won and lost, the player's count of ranked games with the last one that was handed in, and when.

- **Write:** `auth.uid === $uid`, and all of these:
  - **The game:** `m = root ratings/{uid}/m`, the last match that was applied to the player's rating, which only an apply writes; it must be a match id. A placement game against Willow leaves the row without one (§4.12), so it hands in nothing. `root matches/{m}/meta/at` is at least `from` and less than `to` of `config/cups/{k}`, and `now <= end`.
  - **Once:** `g === root ratings/{uid}/g`, and more than `data.g` (or than 0).
  - **A win** (`root ratings/{uid}/st > 0`): `w` one more, `l` the same, `p` more by `config/cup/win`, or by `config/cup/run` when `st >= CUP_RUN` and `data.w >= CUP_RUN - 1`: the third win in a row and every further one, all of them in this cup.
  - **A loss** (`st < 0`): only with `root history/{uid}/{m}/why === 'game'`, so one that was played to its end; `l` one more, `w` the same, `p` more by `config/cup/loss`. A conceded game, a timeout, a game that was left and a ruling bring the loser nothing.
  - `n === root profiles/{uid}/n`; `at === now`; no ranked ban (`RBAN`, §4.11).
  - **The first place keeps up:** NR `cup/{k}/top/p >= p`.
  - **Who plays has signed up:** NR `cup/{k}/in/{uid}` exists (below).
- A game has to be handed in before the player's next one is applied, because `ratings/{uid}/m` names only the last. A result that comes in after `end` doesn't count.

**`cup/{k}/top`** = `{u, n, p}`: the first place. It is written by `u` itself, with `n` and `p` as they are in its own row NR, and only with more points than before. So it is always the true best, and of several players with the same points the one who got there first. Once `now > end`, whoever stands there has won the cup. Never deleted by a client: taking a cheater out is a correction in the console (OPERATIONS.md).

**`cup/{k}/in/{uid}`** = when the player signed up, **`cup/{k}/n`** = how many have. Signing up says that a player is coming, no more: every ranked game in the hours counts, signed up or not, and the first one that is handed in signs its player up. So whoever has points in a cup is in its number too. Row and number change in one update:

- **A new row:** `auth.uid === $uid`; root has none; `=== now`; NR `n` is root `n + 1`, or 1 when there was no number; and one of two things comes with it:
  - **The player signs up:** `now < to` of `config/cups/{k}`, also long before the hours begin; `POSTER`; a username; not `RBAN`; and the stamp `rate/{uid}/cup`, NR `at === now` and root `at !== now`. Its own rule keeps a minute between two such updates (`CUP_SIGN_UP_GAP_MS`), because everybody who looks at the cup hears of each. One update can sign up for several cups; a page shows only one.
  - **A game is handed in:** NR `cup/{k}/s/{uid}/at === now`, which the rule above proves, until `end`.
- **Taking it back:** the own row goes; NR `n` is root `n - 1`; `now < to`; and the player has no points in this cup, NR. It needs no stamp: the way back in does.
- **`n`** changes only together with the writer's own row: root and NR differ in whether `cup/{k}/in/{auth.uid}` exists. By how much is that row's rule. So it is always the number of rows, and a page that shows it reads one value, never the rows. One account counts once; who has several inboxes can count several times.

`newCupRow(old, rating, points)` computes the row, `cupScoreUpdate(input, ts)` the update: the row, the first place when that has fewer points, and the sign-up of a player without one. `cupSignUpUpdate(k, uid, ts)` signs up, `cupTakeBackUpdate(k, uid)` takes it back. All three let the server add to the number (`increment`), so of two players at the same moment both are in, and nobody has to read it first; a number that is out of date is refused.

**The client** (`src/net/cup.ts`, one for each page). `cupsAt(calendar, now)` says which cup is on, which one comes and which was the last, and when that changes. The page listens to the own row of the cup that began last and reads the first place of the last one that is over: the champion, when it has at least `CUP_CROWN_MIN` points, wears a crown beside the name until the next cup is over (`src/ui/crown.ts`). It looks at the own rating, which the page follows anyway, and hands in what belongs to the cup that is on, also a game that another page applied while this one was closed. When the update is refused because another player took the first place in between, it reads both rows again and tries again, up to five times. A result of the page's own that the server takes back is let go, and handed in once it is there for good. The table (`src/screens/lobby/CupPanel.ts`) is followed while its tab is on screen.

`src/net/cupSignUp.ts`, also one for each page, is about the cup that is on until its hours are over, and then about the next one. It listens to that cup's `n`, and for an account to its own row, while something shows them: the box on Play, the Cup tab, or the banner's clock, which every lobby has that is not narrow. Before it signs a player up it reads the stamp, and within the minute it sends nothing; without a connection neither, because the SDK would keep the update and send it when nobody expects it any more. When the line has gone silent and the page doesn't know it yet, that does happen: after 15 s without an answer the page says so, and it takes no other change until the server has answered this one.

### 4.18 Past games: `past/{uid}`

Each player's last `PAST_RING` online games, ranked, quick play and cup, for the player's own lists (the lobby's Past games, the Profile tab on phones). Games against Willow never reach the database: the device keeps those (§9).

**`past/{uid}/{slot}`** = `{s, m, k, c?, o, n?, r, a?, b?, t, l, d?, at}`: the player's game number `s` (1, 2, 3, …, in slot `pastSlot(s)`, `k{s % PAST_RING}`), the match `m`, its mode `k`, the cup `c` it was paired in, the opponent `o` and its name `n`, the result `r` (`PAST_RESULTS`), the Ancients the player and the opponent began with (`a`, `b`), the turns `t`, the seconds `l` from the pairing to the end, the rating change `d` of a ranked game, and `at`.

- **Write:** `auth.uid === $uid`; a ring as in SOCIAL.md §4.2, but without a head: `$slot` is the slot of `s`, and a row is overwritten only by a higher `s`, so the ring keeps the newest games. All of this on the row: `m` is a match id whose root `meta` has `$uid` as `a` or `b`; `o` is the other player of it; `k` its `meta/mode`; `c`, if given, a cup key (`CUP_KEY_RE`) of a ranked match whose `meta/at` lies in `[from, to)` of `config/cups/{c}`; `a` and `b`, if given, root `setup/anc/{uid}/d` and `setup/anc/{o}/d`; `d`, if given, root `history/{uid}/{m}/d`, so only after the apply; `n`, if given, a username or a guest's name; `t` and `l` numbers, not below 0; `at === now`.
- **The result** is the match's own, settled: `won` or `lost` when the winner is root `result/applied/w`, else a ruling's non-empty `w`, else the claim's `w` once it is final (FINAL, §4.9: nobody can dispute it any more); `none` when there is no applied or ruled winner and the match has a `void` or a `dispute` (a no contest).
- **Read:** the owner, the whole node, once each time the list first shows: about 200 bytes a game (measured: 2.0 KB for 10 games), so about 4 KB for a full ring.
- Never deleted by a client. The match may be pruned later; the row keeps what the player saw.

**The client** (`src/net/pastGames.ts`, `src/screens/match/past.ts`). A part of the online match screen writes the game once: a casual one as soon as it is final or a no contest; a ranked one once it is applied, with `d`, or as a no contest; and, if the player leaves the result screen before the apply, without `d`. It reads the ring first, skips a match that is there already and takes the next number. The lobby reads the ring once each time it opens. Games that end before both Ancients were picked have no turns and are left out.

### 4.19 Willow's lineage: `lineage/{uid}`

What Willow has learned from one player, for that player's own games against her (the owner, 24 Dec 2026: "holding a copy of all learned decisions from the player. call this a lineage"). After a game against her the player's device goes over the player's decisions and keeps each one that beat her own move in the same situation (`src/game/lineage/`); in a later game she plays the player's move where the situation comes again. Learning belongs to an account, is off until the player turns it on, and needs a verified inbox. Nothing in a match, a rating or anybody else's Willow depends on it.

**`lineage/{uid}`** = `{on, v, at, e?}`: whether learning is `on`; the version `v`, one more at every write; the time `at` of the last write; and the lessons `e`, at most `LINEAGE_MAX`, by slot `e000` … `e249` (`lineageSlot(i)`, `LINEAGE_SLOT_RE`). **`e/{slot}`** = `{k, m, n, g, u, at}`: the situation `k` and the player's move `m` (`LINEAGE_CODE_RE`, at most `LINEAGE_KEY_MAX` and `LINEAGE_MOVE_MAX` characters), how often it was confirmed `n` (1 … `LINEAGE_N_MAX`), its average gain `g` (0 … `LINEAGE_GAIN_MAX`), how often Willow played it `u` (0 … `LINEAGE_USES_MAX`), and `at`.

- **Read:** the owner alone: the whole row, at most about 60 KB (250 lessons of the longest, measured on the emulator), or `v` alone, a few bytes, to learn whether another device has written since.
- **Write:** the owner, an account with a verified inbox of its own (`POSTER`), in one update made by `lineageUpdate(uid, w, ts)`: `v` one more than the row's (1 for a new row), at least `LINEAGE_GAP_MS` after its `at`, with `at` and the `at` of each lesson it writes equal to `now`. Only the slots that changed are sent; a lesson that is gone is deleted in the same update. A write made from an older version is refused: the device reads the row again, merges the lessons by situation and writes once more. Turning learning on or off writes `on` the same way.
- **Delete:** the owner deletes the whole row at any time (Forget), also within the gap. A field or a lesson alone goes only in an update with the next version.
- **Validate:** all of the above, and nothing else: no other field, no bare value in place of the row, of `e` or of a lesson, no slot outside `e000` … `e249`.

**The device** keeps a copy (§9), so Willow learns also without a connection; `src/net/lineageRows.ts` brings the two into step at the next online visit.

### 4.20 Challenges to friends: `chal/{uid}`

A player challenges a friend to a match, and it starts once the friend says yes (the owner, 29 Dec 2026: "both players must accept the challenge to start the match, cannot be queud for any other mtach making in order to use this function"). Writing the row is the challenger's yes. The rules make the match only out of such a row, so nobody comes into a match that they have not said yes to. §6.13 is how it goes.

**`chal/{from}`** = `{to, n, at, v, r?}`: the friend `to`, the challenger's username `n`, when, the protocol version, and the friend's one answer `r`: the match, or `-` (`CHALLENGE_NO`). There is one row for each player, so one challenge at a time; the next one takes its place.

- **Challenge** (`challengeUpdate(input, ts)`): `auth.uid === $from`; `config/flags/challenge === true`; `to` has the uid format (check before building paths from it); `n` is root `profiles/{from}/n`; `at === now`; `v === PROTOCOL_VERSION`; no `r` and no other children; root `friends/{from}/{to}` and `friends/{to}/{from}` exist, and no block in either direction; root `active/{from}` and `active/{to}` do not exist; NR `mm/q/{from}` and `mm/r/{from}` do not exist (the same update deletes them), nor root `mm/q/{to}` and `mm/r/{to}`; and it is **stamped** (`chal`, x = `to`, SOCIAL.md §4.1): `limits/chalMs` after the last one, at most `limits/chalDay` a day, and at most every `limits/chalAgainMs` to the same friend, by root `rate/{from}/chal`, whatever became of the last one. So a no brings a pause with it, and a challenge that is taken back and sent again can't ring at a friend all the time.
- **Answer `chal/{from}/r`**, once (`!data.exists()`), by the friend (root `chal/{from}/to === auth.uid`): `-`, or a mid whose match this same update creates (root `matches/{r}/meta` absent) with NR `meta/a === auth.uid` and NR `meta/b === $from`. The match itself asks for the rest (§4.4): that the challenge is younger than `challengeMs`, that the two are still friends, and that nobody plays or waits in a queue.
- **Delete:** the challenger or the friend, at any time. The challenger takes it back, clears it after the answer, or loses its connection (`onDisconnect().remove()`). A friend's client clears away a row that is older than three times `challengeMs`: nobody else will.
- **Read:** the challenger reads its own row. Each player reads the challenges to them, `orderByChild('to').equalTo(me).limitToFirst(n)` on `chal` with `n <= CHALLENGES_QUERY_MAX` (`.indexOn: ["to"]`). Nobody reads anybody else's.
- **Nothing to prune:** at most one row of about 110 bytes for each player, and it is worth nothing after `challengeMs`.

**What the match counts for** is what a quick match counts for, because it is one (`mode: 'casual'`): it goes into both lists of past games (§4.18), its feats count for the achievements that any match can bring (§4.15), and it moves no rating, SP, history, cup or first win of the day. Nothing in it says that it began with a challenge. `a` is the friend who said yes, `b` the challenger; who begins is drawn as in every match (§7), and no list or count goes by the seat.

**No account, no friends:** guests can't challenge or be challenged. A muted player can (a challenge has no words), and so can one who is banned from ranked.

## 5. Action vocabulary and encoding

The 30 actions are `GameAction` in `willow/src/game/actions/types.ts`. `parseAction` accepts exactly these shapes: the listed keys and no others, the listed types, and the cross-field checks. A key whose value is `undefined` counts as absent (JSON drops it); `null` is never valid. Id lists hold 1 to `ACTION_MAX_IDS` distinct card ids.

| `t` | Fields | Family | Online notes |
|---|---|---|---|
| `selectAncient` | `defId`: Ancient id | ancients | Never in the online log: the setup picks are replayed as these (§7). |
| `reselectAncient` | `defId`: Ancient id | ancients | The new Ancient of a Grow or an `exileCancel`, before anything else (§7, §8). |
| `advancePhase` | none | turn | |
| `endTurn` | none | turn | |
| `passPriority` | none | priority | |
| `playCard` | `cardId`; `target?`; `pay?`: `{k: 'discard', cardId}`, `{k: 'extraLandscape'}` or `{k: 'sacrificeLandscape'}` | plays | `pay` is a Wasp's second price (§8); `pay.cardId` must differ from `cardId`. A Cancel's `target` is the stack entry it takes (§8). |
| `declareAttackers` | `cardIds`: id list; `on`: boolean | combat | |
| `declareBlockers` | `pairs`: 1–52 `[blocker, attacker]`, each blocker once, blocker ≠ attacker | combat | |
| `withdrawBlockers` | `cardIds`: id list | combat | The defender takes back the blocks of these beings, before `finishBlocks` (§8). |
| `finishBlocks` | none | combat | The defender ends the blocks step. |
| `chooseDamageMode` | `mode`: `additive` or `multiplicative` | combat | |
| `useAncient` | `target?` | ancients | Only Smoldering Volcano takes a target. Its player keeps priority (§8). |
| `recycle` | `cardId` | ancients | The card of the opponent's hand that the player of a used Cavern of the See owes (§7, §8). |
| `exileCancel` | `cardId` | ancients | A Cancel of the hand for a new Ancient (§8). |
| `sacrificeLandscape` | `cardId` | sacrifice | |
| `discardThree` | `cardIds`: exactly 3 distinct ids | discard | Three cards of the hand for a new one (§8). |
| `ritualAdd` | `cardId` | rituals | In the opponent's turn only for two of one name (§8). |
| `ritualRemove` | `cardId` | rituals | |
| `ritualDraw` | none | rituals | The two of one name in the ritual zone for a card (§8). |
| `ritualForm` | none | rituals | The ritual that the cards of the ritual zone make up happens (§8). |
| `resolveRitualTarget` | `target` | rituals | |
| `cancelRitualTarget` | none | rituals | |
| `cultivate` | `yardBeingId`; `sacrificeIds`: id list without `yardBeingId` | abilities | |
| `study` | `yardSpellId`; `sacrificeIds`: id list without `yardSpellId`; `target?` | abilities | The same `target` as for that spell from the hand (§8). |
| `evolve` | `wp`: integer 0–`EVOLVE_MAX_WP`; `landscapeId` | abilities | |
| `nourish` | `beingId`; `yardLandscapeId` (≠ `beingId`) | abilities | |
| `lastBreath` | none | abilities | |
| `sacAncientAndLandscapes` | `landscapeIds`: exactly 2 distinct ids | sacrifice | The Ancient that is still there and two landscapes for three cards; a `discard` is owed then (§7). |
| `discard` | `cardId` | discard | |
| `concede` | none | concede | Either player, any time; ends the game. |
| `claimTimeout` | none | turn | The pending player, whose client sends it at the deadline, or the waiting player `turnGraceMs` later (§6.8). |
| `claimAbandon` | none | turn | The present player once the opponent's match presence has been off for `abandonMs` (§6.9). |

Duplicate ids in a list are rejected because no legal action has them and today's engine would count a duplicated sacrifice twice (`cultivate` and `sacAncientAndLandscapes` copy the card into the yard twice).

**Encoding** (`encodeAction`): canonical JSON with no whitespace; `t` first, then the other keys sorted by UTF-16 code units; nested objects sorted the same way; arrays in their given order; `undefined` dropped. Equal actions always give equal strings. Every value an action takes is ASCII letters, digits, `_` or `-` (ids, uids, words, numbers), so the text holds only those and `{ } [ ] " : ,`: the rules refuse any character outside printable ASCII (§4.8). Example: `{"t":"playCard","cardId":"c3","pay":{"cardId":"c9","k":"discard"},"target":"opponent"}`.

**Size:** the canonical JSON is at most `actionMaxLen` (512) characters; longer actions are rejected. With `c<n>` ids of up to four digits (a game creates a few hundred ids), 52 attackers take at most 463 characters and 26 blocker pairs take 501, far beyond any real board. With legacy uuid ids, a dozen ids already exceed the cap.

**Validation:** `parseAction(raw)` returns `{ok: true, action}` with a fresh normalised copy (keys in canonical order, so `JSON.stringify` of it equals `encodeAction` of it) or `{ok: false, reason}`. It never throws, also on hostile objects (getters, proxies, cycles). **Decoding:** `decodeAction(json)` reads `actions/{key}/a`: a string of at most `actionMaxLen` characters, valid JSON, a valid action, and canonical (`encodeAction(action) === json`); anything else is rejected, so every action has exactly one spelling on the wire. Game legality is the reducer's job, not the parser's.

## 6. Match lifecycle

`TS` = `serverTimestamp()`. `serverNow()` = `Date.now() + .info/serverTimeOffset`. `digest(S)` below always means the timeless digest `digest(S, {timeless: true})` (§7). Every multi-path map below is ONE `update(ref(db), map)`.

### 6.1 Lobby

1. An account is signed in already; anyone else signs in anonymously, with the guest name `Guest-` plus 4 digits.
2. Connect to the database only when the player enters Online (Spark allows 100 connections). A game against Willow uses none, unless the player searches meanwhile (§6.2) or friends can challenge them there (§6.13).
3. Presence as in §4.1, `st: 'lobby'`. Show how many are online, on every tab, and the list from the one presence query; render names with `textContent` only.

### 6.2 Queue and pairing

This is the casual queue. The ranked one works the same way on `mm/r`; §6.12 has what differs.

1. **Join:** `onDisconnect(mm/q/{me}).remove()`, then `update(ref(db), casualJoinUpdate(me, TS))` (`src/net/matchmaking.ts`: the entry `{at: TS, v: PROTOCOL_VERSION}` and the stamp `rate/{me}/q`, §4.2), at least 2 s after the player's last join; presence `st: 'queue'`.
2. **Watch** `active/{me}` (and your own `claim`): a mid appearing there means you were paired. While a pairing update of yours is unanswered, the SDK shows its local copy at `active/{me}`, on the claim and at the meta, to listeners added later and to `get()` as well: trust none of them until every such update (a cancelled search's too) has settled. A claim on your entry while `active/{me}` names no match means its creator has cleared your lock already (a dispute allows that, §4.3), and nobody can pair a claimed entry: once no update of yours is in flight, delete the entry (the owner may) and write a new one. A claim and its lock can reach you as two messages, so wait a moment before acting on a claim that has just appeared (the client waits 1 s).
3. **Find a partner** with the queue query: candidates are other entries without `claim`, with `v === PROTOCOL_VERSION`, younger than `queueMaxAgeMs`, whose owner's presence is on and whom you have not blocked (a block in either direction refuses the pairing, §4.4; you can't see theirs, so leave a player out for 60 s after a refusal you can't explain). Who is there is asked of the players in the queue only: follow `presence/{uid}/on` of each entry's owner, not the list of who is online. Until one is answered, its entry and every later one count as not there yet, because each entry's partner depends on all earlier ones. Convention (not a rule): the entry with the smaller `at` (ties: the smaller uid) initiates; a newer entry initiates too once it has waited 5 s unclaimed. Correctness comes from the atomic update, not the convention. If your entry exists but the query is full without it (`QUEUE_QUERY_MAX` older entries), also read `orderByChild('at').startAt(yourAt, me).limitToFirst(n)` and pair on that window, where you are the oldest: otherwise older entries could hide every newer player. Delete the entries the rules let anyone delete (§4.2) as you see them, a few per look: too-old ones always, stale ones once their owner's presence is known to be off. Your own entry stops being a candidate at `queueMaxAgeMs` too; another client deletes it, and you write a new one with a new `at`. After a casual match that this player voided as `noshow`, its next searches leave that opponent out for 30 minutes (`NOSHOW_SHUN_MS`), even when nobody else is there: a ghost that keeps an entry in the queue would be paired with the same player again and again. The page keeps this in memory, so a reload forgets it. Ranked has no such rule.
4. **Pair:** `mid = push(ref(db, 'matches')).key`, then `update(ref(db), pairUpdate(mid, me, them, TS))`. It writes `matches/{mid}/meta`, both `claim` slots and both `active` locks, all or nothing. A permission error means someone else won the race: re-evaluate, and look at your own entry again first (it may have been claimed or deleted meanwhile; write it again if it is gone).
5. **Both players then** delete their own queue entry (and cancel its onDisconnect) and join the match (§6.3).

A queued player may be paired at any moment, also while playing "Willow while you wait" (presence stays `st: 'queue'`: to the others they search). Its client must then join within `noShowMs`, or the match is voided as `noshow`.

### 6.3 Join

Match presence as in §4.6, and presence `st: 'match'`. Read `matches/{mid}` (participants may read the whole match).

### 6.4 Handshake: commit, reveal, seed, picks, start

1. **Commit.** `secret` = 32 bytes from `crypto.getRandomValues` (it works on plain-http pages too). `s` = its 64 lowercase hex characters. Store `localStorage[SECRET_STORAGE_PREFIX + mid] = s` **before** writing, so a reload can still reveal, with the match's `meta/at` beside it (§9). Commit a stored secret only if it was made for this very match: an id can come back once the prune has deleted its match, and an old secret was revealed there. `h` = lowercase hex of `SHA-256(secret)` (the 32 bytes, not the hex text). `set(commitPath(mid, me), {h, at: TS})`.
2. **Reveal.** Once both commits exist: `set(revealPath(mid, me), {s, at: TS})`.
3. **Verify.** When the opponent's reveal arrives: `hex(SHA-256(bytes(s_o))) === c[o].h`, else dispute `{seq: 0, why: 'reveal'}`.
4. **Seed.** `seed` = the first 16 bytes of `SHA-256(bytes(s_a) ‖ bytes(s_b) ‖ UTF-8(mid))`, where `a` and `b` are `meta.a` and `meta.b`. It is passed to the engine as `opts.seed` (a 16-byte `Uint8Array` or its 32 lowercase hex characters; `rng.ts` `seedFrom128`).
5. **Pick.** Within `ancientMs` of the later reveal: `pickUpdate(mid, me, d, TS)`. Picks are simultaneous: the honest UI shows the opponent's pick only once both exist. (A modified client could read it first; the pick is not commit-revealed in Phase 0.)
6. **Start.** Compute the start state `S0` (§7). Whoever sees both picks writes the start marker: the second picker merges it into its pick update (`{...pickUpdate(…), ...startUpdate(mid, me, toActOf(S0), digest(S0), TS)}`); if both picks are already in, either client writes `startUpdate(…, TS, since)` alone, with the later pick's stored `at` as `since`, from which the first wait counts (§4.7). The first write wins; a permission error means the other client wrote it.
7. **Check the start marker:** `head.toAct === toActOf(S0)` and `head.h === digest(S0)`, else dispute `{seq: 0, why: 'start'}`. This also catches two clients built from different engines before any move.

Setup deadlines (rule-checked, §4.9): opponent never commits → `void noshow`; opponent commits but withholds its reveal → `claim noreveal` (the withholder loses, so walking away after seeing the seed costs the match); no pick in time → `void noancient` in a casual match (no contest), and in a ranked one `claim noancient` by the player who did pick (the other loses).

`crypto.subtle` (SHA-256) is missing on plain-http LAN origins, which are not secure contexts: ship a small JS SHA-256 fallback.

### 6.5 Moves

1. Only the pending player moves (`head.toAct === me`), except `concede`, `claimTimeout` and `claimAbandon` (§4.7). Dispatch is serialised per client: one move in flight.
2. `parseAction(action)`; apply it locally with `ctx = {now: serverNow(), online: true}`; if it is illegal, nothing is written.
3. `a = encodeAction(action)`, `h = digest(next)`, `toAct = toActOf(next)`, and when the game is over `claim = {w: next.winner, why: whyOf(next)}` (§6.7).
4. `update(ref(db), moveUpdate({mid, seq: head.seq + 1, by: me, a, h, toAct, claim, due}, TS, {meta, head}))`: the write-once `actions/{actionKey(seq)}` and `head` with seq + 1, its counters and its times (and the claim) in ONE atomic update. `due` goes only with a `claimTimeout` (§4.8). Not `runTransaction`: a transaction writes one location, so the log would need a second, non-atomic write (D2 §4.3).
5. On a permission error the slot was taken or the head moved (for example the opponent's timeout claim landed first): drop the optimistic state, catch up from the log (§6.6) and decide again. Send nothing before that is done, or on a slow line the next claim is on its way before the stored head could be compared. The move may be in the log all the same, written by you: when a connection ends before the server's answer has come, the SDK sends the write again, and the second one is refused. Then it counts. It is the same with a pick (§6.4 step 5), which stands in `setup/anc/{me}`.
6. The client's authoritative state is the replay of the log with each entry's server `at` (§7); the optimistic apply in step 2 only gives immediate feedback.

### 6.6 Replay, catch-up and digest compare

On join or rejoin read `matches/{mid}` once, turn `actions` into pairs with `actionEntries()`, replay, then listen: child-added on `actions` from the next key (`orderByKey().startAt(actionKey(next))`), and a value listener on `result`. Listen to `head` only while there is none, until the start marker is checked. From then on every entry carries the head on: `headAfter({meta, head}, {seq: n, by, toAct: toActOf(state), h: E.h}, E.at)` is what its writer stored, so sending it again would double the traffic of a match and say nothing new.

**When the connection goes and comes back,** the log's listener goes with it: then read the log from the next entry you need, with the stored head (below), and listen again from the entry after that. Read it from the server: a `get()` of a query that is listened to answers with what the SDK shows there, a move of your own that is unanswered included, and if the server refuses that one, you have replayed a move that was never made. The listener's query has no end, so give this one an end, `endAt(actionKey(maxSeq))`. A listener that stays on gets everything in its range again as soon as one entry in it is new, because the server compares one hash for the whole range. The exception is a move of your own that is unanswered (§6.5): leave the listener on while there is one, and put none on before it is settled, because a new listener shows that move with the time that the SDK guesses.

Replay from `S0` (after checking the start marker, §6.4 step 7). For each `n = 1, 2, …` in order with no gaps, with `E` = `actions/{actionKey(n)}`:

1. `E.by` is `'a'` or `'b'`, `E.at` is a number, `E.h` has the digest format;
2. `decodeAction(E.a)` succeeds, else dispute `parse`;
3. the writer, `meta[E.by]`, was allowed (`checkTurn`): it is `toActOf(state)`, and if the action is no `claimTimeout`, `E.at` is less than `turnGraceMs` after the end of their game clock (`gameClockEnd()`); or the action is a `concede` (either player) or a `claimAbandon` (the rules check presence); or it is a `claimTimeout` and `E.at >= state.deadline.at + turnGraceMs`, with the deadline of the replayed state (§6.8). Else dispute `toAct`. Once the state has a winner, step 4 refuses every entry instead;
4. `applyAction(state, meta[E.by], action, {now: E.at, online: true})` succeeds, else dispute `illegal`;
5. `digest(newState) === E.h`, else dispute `digest`.

Step 3 is needed because a peer does not see the stored heads, and because the rules don't know the turn clock. The previous mover writes `head.toAct`, the rules let that player move, and every move overwrites the head; a peer that reads it (below) gets only the latest one. A false `toAct` would let its writer take the actions of §7 out of turn, or claim the other player's timeout without the grace, and then write a true `toAct` again. And the rules take a waiting player's claim `turnGraceMs` after the last move, when the other one's turn clock may still run. And while a false `toAct` puts a player's time onto the other one's game clock (below), the rules go on taking that player's moves when their own is over. Step 3 finds the first entry that they let through. An honest log passes it: the waiting player's client claims by the same deadline and the same grace, and says so in the entry (`due`, §4.8), so that by the server's clock it comes no sooner.

**The stored head** is read with the match on join, after a refused write and before the next one, after a reconnect, and when the log has a winner but no claim follows for 1.5 s. A client never goes by it. It has a head of its own, worked out from the start marker on (`headAtStart()`, then `headAfter()` for each entry), and compares: if both are at the same move (`n === head.seq`), everything in the stored one must be the same, `toAct`, `by`, `at`, `h`, both counts and all four times, else dispute `toAct` (`checkTip()`). The rules count both game clocks by the stored head and can't see a false `toAct`: while it names the wrong player, the time that one player is asked goes onto the other one's clock. The next head may name the right player again, but its times stay wrong. A false head cannot hide from this for long: the rules then refuse the next write of the player who goes by the log, because it counts on from other times, the automatic timeout claim (§6.8) at the latest; and the one ending that nobody writes after is the one without a claim.

If a claim exists: `claim.seq === head.seq`, `claim.h === head.h`, `claim.w === state.winner` and `claim.why === whyOf(state)`, else dispute `claim`.

**On any mismatch:** write `dispute/{me} = {seq: n, why, at: TS, v: PROTOCOL_VERSION}` (`resultDispute()`; unless the claim is already final), save the debug log (§9), and end the match on screen as **No contest**. The dispute freezes the log. While a result of your own is unanswered (a move that may carry a claim, a void, a forfeit, an `ok`), it waits: behind one that the server takes it would be refused, and one that the server refuses must not keep it back, or a changed client that writes at just that moment has its way. In a ranked match send it with `rankedDisputeUpdate()`; in a casual one write it alone and then, best effort, its record (§4.13).

### 6.7 Game end and the result

1. The move that ends the game carries the claim in the same update (§6.5 step 4): `{w, why, by, at, seq, h}`. Nobody can claim a win in the middle of a game, and the ending move cannot exist without its claim. A move that brings a player to zero and opens a final-blow window (§8) does not end the game, so it carries no claim (its `toAct` names the striker). The window's deciding move carries it instead, with `why: 'game'`: the striker's decline (`passPriority` on the window's empty stack), the claimed `finalBlow` timeout that applies the decline, or the pass (a claimed `stack` timeout's included) that resolves the window's stack. A `concede`, a `claimAbandon` or the end of a game clock (`time`, §6.8) in a window ends the game with its own claim, as anywhere else.
2. The claimer's opponent replays the ending move and checks the claim (§6.6). If everything agrees, its client writes `ok/{me} = TS` automatically (in a ranked match together with the rating change, §6.12); otherwise it disputes.
3. The claim is **final** at once if it is a forfeit or a concede (`FINAL_AT_ONCE_WHYS`); else with the opponent's `ok`, or when nobody has disputed it for `disputeWindowMs` (FINAL, §4.9). Presence plays no part. Clients show it with `matchOutcome()`: `claimed` (waiting, at most until `finalAt(claim)`, which is `claim.at + disputeWindowMs`), `final` (Victory or Defeat), `nocontest` (a void or a dispute). It knows nothing of a ruling: for a ranked match ask `rankedWinner(result)` too (§6.12).
4. Once a claim, void or dispute exists, each client deletes its own `active/{me}` and returns to the lobby: after the opponent's claim only when it has been checked or is final, and with a mismatch only when the dispute is in, so that somebody who leaves before that is brought back. Its queue entry is long gone (§6.2 step 5).

`whyOf(state)` is `claimWhyFor(state.endReason)`. The reducer sets `endReason` (also the `gameOver` event's `why`) to one of `END_REASONS`: the engine's `life`, `landscapes`, `imagination`, `everyKind`, `deck`, `noLandscapes` and `finalBlow` (§8), plus `concede`, `afk`, `time` and `abandon`. These four map to themselves and every other win to `game`. There are no draws: the engine always names a winner. The one end without a winner, the pregame abort (`aborted: {why: 'noancient'}`), cannot happen in an online log (§7); `claimWhyFor('noancient')` is `null`.

### 6.8 Time

An online game keeps time by the rules of MTG Arena. `game/clock.ts` works the clocks of both players out of the log, from the server's time of each entry, so both peers, a reload and a replay get the same ones. A game against Willow has none of them: there each decision has 30 s (`WILLOW_TIMERS`), and the game can be paused.

| Clock | How long | When it runs |
|---|---|---|
| Game clock | `gameClockMs` for the whole game, 15 minutes | Whenever the game waits for the player, from the moment it begins to. The first wait begins with the later Ancient pick. |
| Turn clock | `turnClockMs` (61 s) in the player's own turn, `answerClockMs` (45 s) in the other player's, and what is added | The same, but only from `clockDelayMs` (2 s) after the game began to wait for them; while it goes on asking the same player in one turn, no new delay. What is used stays used until the turn ends. A new turn gives both players a full one. |

**Added time** goes to the turn clocks, in seconds of `addedSecondMs`. What has a `*` fills a clock up to `answerClockMs` left at most, and what has a `**` up to its own seconds left at most, extra time not counted. A move that begins a new turn adds nothing.

<!-- contract-added-time:begin -->
| When | The turn player | The other player |
|---|---|---|
| The turn player has made a complete move | +7 | |
| The other player has made one | | +7 `*` |
| `pre` begins | | +15 `*` |
| `attackers` begins | +20, and +2 for each being that can attack, up to the number of beings that the other player has in play | |
| `attacked` begins, so the attack is made | +7 | |
| `blocks` begins, or nobody can block and `pre-damage` begins right after `attacked` | +15 | +10, and +3 for each being that can block, up to the number of attackers |
| `after` begins, so the damage is dealt | +7 | +7 `*` |
| `play2` begins, or the turn goes past it to `end` | | +15 |
| A final-blow window opens (§8) | +20, if they are the striker | +20, if they are the striker |
| A new Ancient is asked for (§8) | +15 `**`, if they choose it | +15 `**`, if they choose it |
<!-- contract-added-time:end -->

The complete moves are `playCard`, `useAncient`, `exileCancel`, `sacrificeLandscape`, `discardThree`, `ritualDraw`, `ritualForm`, `study`, `evolve`, `nourish`, `lastBreath` and `sacAncientAndLandscapes`. A choice that one of them asks for adds nothing, nor does what can be done and undone, `cultivate` included, which is free and can change one being for another and back: so nobody gains time by going to and fro. In MTG Arena every attack has its step for the blockers. Here it goes by when nobody can block, and only its time stays. Arena has no final-blow window either: a player whose time in the other one's turn is used up would lose it unseen, so its striker gets 20 s for it. And whoever has a new Ancient to choose has at least 15 s left for that, for the same reason: once the time is up they keep the one they have.

- **The rope** is the last `ropeMs` (30 s) of a clock, shown while the player is asked.
- **Extra time.** Each turn of their own that ends without the rope having shown on the turn clock counts for a player. Three of them (`quickTurns`), in a row or not, earn 30 s once (`extraTimeMs`), and a player keeps four at most (`extraTimeMax`); with four, no turn counts. Nobody begins with one. A turn clock that runs out takes the next one by itself, in either player's turn.
- **Time up.** When the turn clock has run out and no extra time is left, the game answers for the player, by the table below, and at once whatever else it asks them in that turn. Time that is added later in the turn can be used again.
- **Losing on time.** A player loses when their game clock runs out (`time`), also in a final-blow window. And they lose when their turn clock and extra time run out after they were asked for `idleMs` (150 s, the delays not counted) without an answer of their own (`afk`), unless a final-blow window is open: it decides the game (§8). An answer is every accepted action but `claimTimeout` and `claimAbandon`, so an auto-pass is one too. Only the end of a turn clock can lose the game this way: a player who does nothing at all is asked for about three minutes first. The claim that ends the game carries `claim {w: the other player, why}`.
- **The deadline** of the running wait is `state.deadline = {actors, kind, at, since, from}`: the wait began at `since`, the last entry's `at`; the turn clock runs from `from`; and `at` is the end of the turn clock with all the extra time, or of the game clock if that comes first. What a timeout does then, `time`, `afk` or the default (`timeUp()`), is settled when the wait begins, so it makes no difference who claims it and when. After a claim nothing is left of the turn clock and the extra time. A game clock that was over before the wait began puts `at` into the past, so its grace isn't given again.
- **Who claims.** The engine takes `claimTimeout` from the pending player at any time (the rules from its `due` on, §4.8), and from the other one once `ctx.now >= deadline.at` and the stored deadline matches who is pending. The clients send it by themselves (`match/online/deadlines.ts`): the pending player's own when `serverNow()` reaches the deadline, and the waiting player's, if the other one hasn't, `turnGraceMs` (15 s) later, and `DEADLINE_MARGIN_MS` (150 ms) on top of it. A claim is meant for one head and is dropped once the match has moved on. One that is refused, because the server's clock says "not yet", is sent again: every half a second, and after `DEADLINE_QUICK_TRIES` (40) refusals every ten seconds, for as long as the match waits. So is one that the page itself could not take just then, because a result of its own was unanswered or its clock had been put back. How long to wait goes by a clock that nobody sets (`performance.now()`). The voids and forfeits of §4.9 are written in the same way.
- **Held claims.** While this client's abandon claim is pending (§6.9), it holds its own claims that would end the match in favour of the player who is away: one by which its player loses on time, and the decline of their final blow (`finalBlow`). If the opponent comes back first, such a claim goes out at its deadline, or at once if that has passed. Every other claim goes out as always.
- **What the rules check, and what only the replay does.** The rules know when the last move was, who is asked since when, and what is used of both game clocks (§4.7). They don't know the turn clock, because that takes the game. So a waiting player's claim passes them from `turnGraceMs` after the last move on, and `time` only when the game clock has been over for that long (§4.9). A claim that comes sooner than `turnGraceMs` after the deadline is an entry that the opponent's replay refuses and disputes (§6.6 step 3). The other way round, a changed client can go on answering after its turn clock has run out. Silence helps it for `turnGraceMs`, because then the waiting player's client claims. With a move at least that often it can hold its turn for longer, because the rules count that time from the last move. But all of it comes out of its game clock, and `turnGraceMs` after the end of that the rules refuse its moves (§4.7, rule 1), and so does the replay (§6.6 step 3). It refuses none for being later than the turn clock: an honest one can be late too, when the connection was away.

**What the game does for a player whose time is up** (`game/pending.ts` says who is pending, `actions/turn.ts` applies the default):

| Pending kind | Who | Default when the timeout is claimed |
|---|---|---|
| `discard` | the player who owes a discard | discard the last card in hand |
| `recycle` | the player of a used Cavern of the See (§8) | choose the last card of the opponent's hand |
| `newAncient` | the player who has a new Ancient to choose, after a Grow or for a Cancel; the turn player first when both have (§8). Never in a final-blow window | keep the Ancient they have, or have none |
| `finalBlow` | the striker, while its final-blow window's stack is empty (§8) | pass: the decline, which ends the game |
| `stack` | the priority holder | log "Priority timed out — auto-passed." and pass |
| `damageChoice` (after the blocks, before the last answers, §8) | the turn player | additive damage |
| `blocks` | the defender | `finishBlocks`, with the blockers chosen so far |
| `predamage` | the priority holder | pass |
| `respond` (in every step with priority, §8) | the priority holder on an empty stack: the other player in any step, the turn player in `draw`, in `end`, and in combat but for the choice of the attackers | pass |
| `early` (replenish; never online, §7) | the turn player | `advancePhase` |
| `main` (the two play phases, the attackers) | the turn player | `advancePhase`, with the attackers chosen so far |
| `pregame` (never online, §7) | players without an Ancient, for `pregameMs` | abort, no contest |

- **Auto-pass.** In a `stack`, `predamage`, `respond` or `blocks` window the pending player's own client may pass by itself when that player has nothing to respond with (`stopReasons()` in `game/legal.ts`; `match/online/autopass.ts`). An Ancient, a Cancel that could bring a new one and a spell in the yard count only where they couldn't wait until that player has priority again, because nearly everybody has one of them to use at nearly any time. An Ancient can't wait while a Grow of its player's own lies on the stack, which takes its place. A block that is declared can still be taken back, so the end of the blocks stays with the defender. Some `respond` windows go by as a rule, even with a card that could be cast, because the same card can be cast in a window near it that does stop (`isQuiet()`): the turn player's own, the end of the turn included, and the other player's in the draw step, in the play phases, after the damage, and after the attackers while nobody can block (nor the Insects of a Nest of Swarm that they still have). There only what waiting would lose stops it: an Ancient or a Study whose gain would be gone; a ritual's target that is still to choose; a spell of the hand that wins now, unless the player's own play phase is still to come; a loss that is near after the damage, or with the card that the other player has just drawn; and as one's own turn ends, a loss by that end or right after it, and a ritual that lies ready and takes one's own turn. It is an ordinary `passPriority`, sent 800 ms after the window came on screen (150 ms where there is nothing new to see: a window that goes by as a rule, or one over a card that the player has just cast), and not for a player who may have left (`missedDeadline()` in `match/autoPassSetting.ts`): one who has missed a deadline and not acted since (`state.timeouts`: a claimed timeout counts, but for `pregame` and `early`, and any move of their own sets the count back to 0), when the game had by then asked them for `answerClockMs` or longer without an answer (`clocks[uid].idle`). Somebody whose time ran out while they were playing is only slow, and without auto-pass the next turn would stand still in its first window. While it is held like that, its switch says that it is paused. Against Willow it works the same way (`match/local/WillowDriver.ts`), with the same switch (`AUTO_PASS_STORAGE_KEY`).
- **A final-blow window** (§8) waits on the striker as `finalBlow` only while the window's stack is empty. Once the striker has cast a blow, the window's stack is the `stack` kind like any other: it names the priority holder (the striker after each blow, its own or the opponent's answer; the opponent after the striker's pass), and its default is a pass.

### 6.9 Abandon

- A player's match presence goes off through its onDisconnect or when it leaves the match screen; `on: true` again (reconnect, return, or self-heal) stops the clock.
- The server notices a silent network drop only after a delay, so a vanished player is claimable `abandonMs` after that moment, not after the drop itself. A missing or stale presence never allows a claim (the rule needs `on === false` for `abandonMs`), which errs towards "still online".
- Once the opponent's match presence has been off for `abandonMs`, the present player's client automatically writes `claimAbandon` with `claim {w: me, why: 'abandon'}` in one move update (rule 4 of §4.7). It is final at once.
- Before the start marker, presence does not matter: `noshow`, `noreveal` and `noancient` cover the handshake. The reducer also refuses `claimAbandon` before both Ancients are picked, so a disconnect during the picks ends in a casual match as the no-contest `void noancient`, the online form of the engine's pregame abort, and in a ranked one as the `noancient` claim.
- `claimAbandon` is online only; the engine trusts the rules for presence and makes the actor the winner (`abandon`).

### 6.10 Reload and rejoin

1. After sign-in, read `active/{me}`. None: go to the lobby. An account then also settles what `rk/pend/{me}` names (§6.12).
2. Read `matches/{mid}` once. If `result` holds a claim, void or dispute: show the outcome (confirm with `ok` first if you are the claimer's opponent and the claim checks out, or dispute it; in a ranked match as in §6.12), clear the lock, go to the lobby.
3. If `meta/v` is another version's, nothing is replayed: write the `version` void (§4.9), show the no contest and clear the lock. Every client does this by itself, the one that comes second finds the void there.
4. Otherwise rejoin match presence (§4.6) and resume. In the handshake, use the stored secret; if it is gone you cannot reveal, and you lose by `noreveal`. In play, replay from `S0` checking every digest (§6.6), then listen from the next key.
5. A lobby that offers the running match (`watchActiveMatch()`) also follows its `result/void`, since the opponent's client clears only the opponent's lock: once there is a void it deletes the player's own lock (§4.3), forgets the match's secret when the server has let the lock go, and offers Play Online again.

### 6.11 Leaving

- **Exit to lobby (the game stays active):** match presence `on: false`; the opponent may claim `abandon` after `abandonMs`. Coming back within that time continues the match; the clocks have run on (§6.8).
- **Concede:** a `concede` move with `claim {w: opponent, why: 'concede'}`.

### 6.12 Ranked: from the queue to the rating

A ranked match is played like a casual one (§6.3 to §6.11). What differs comes before it and after it, and inside it one thing: who doesn't pick an Ancient in time loses (§4.9).

**Before the queue.** Show the player the first thing that is missing, instead of letting the join fail: ranked is open (`config/flags/ranked`); an account, a username, a verified email, its inbox (§4.11); no ranked ban; fewer than `maxOpenDisputes` disputed games waiting; no pending ranked match (settle it, below); a game left today. The first click on Ranked writes the ratings row with `initRatingUpdate(me, config.elo.start, TS)`.

**Queue and pairing,** as in §6.2, with these differences:

1. **Join** `mm/r/{me}` with `{at: TS, v: PROTOCOL_VERSION, r}`, `r` being your rating, in one update with the delete of a placement game's ticket left open: `rankedJoinUpdate(me, entry)` (`src/net/matchmaking.ts`, §4.12).
2. **Find a partner** among the entries within `maxGap` of you. Neighbours in the queue may not fit, so everybody goes through it in the same way: from the oldest entry on, each entry that is still free gets the oldest later one it fits. Within a pair the older entry initiates at once, the newer after 5 s.
3. **Pair:** read `ratings/{them}` and both `rk/pp` rows, look up `stakes = rankedStakes(config.elo.rows, mine.r, theirs.r)`, and send `rankedPairUpdate({mid, a: me, b: them, ratings, stakes, place: config.elo.place, day: utcDay(serverNow()), pairings}, TS)`. A refusal is a lost race, or it has a reason you can't see, such as their block or their ranked ban: leave that player out for 60 s.

The match screen can show what is at stake from the meta: `a` wins `sa` or loses `sb`, `b` wins `sb` or loses `sa`, and nothing moves when `pl` is true.

**A placement game against Willow** (N20.10, `src/net/willowPlacement.ts`). While the player is in placement (`ratings/{me}/g` below `config/elo/place`), a ranked search offers the next placement game against Willow from its first second until it ends (N20.14, the owner: "keep the button up during finding a match if applicable"), beside "Play Willow while you wait". It counts toward placement only (§4.12):

1. **Start,** once the player has agreed that a game left or conceded doesn't count: one update ends the search and makes the ticket, `willowTicketUpdate(me, TS)` through the matchmaker's `leaveWith()`. Meanwhile the matchmaker makes no pairing attempt and doesn't write the entry again; an attempt already in flight is answered first. Refused, the search goes on as it was, and a pairing that came first wins. Then read `rk/wt/{me}/at` back and note the game on the device (§9); a ticket whose time can't be read is deleted again.
2. **The game** is local, on `#/willow/placement`, against Willow as she is for everybody; learning still goes over it afterwards (§4.19). The device notes how it ended: won, lost, conceded by the player, or left before its end (also by a page that goes away).
3. **The count,** as a lobby opens, never at the same time as a start: read `rk/wt/{me}`. A game this device played to its end, won or lost, under that same ticket counts: `willowPlacementUpdate(me, old, utcDay(serverNow()), TS, {place, board})`, the ratings row just read, and the board row of `config/season/k` with the username when it places. Refused twice, the update goes without the board row; refused once more, or placed meanwhile, the ticket is deleted instead. The ticket of a game left, conceded or never begun is deleted, and so is one this device knows nothing of. A game still being played, in another tab say, is left alone: the next ranked join deletes its ticket if it never comes back.

**After the game** the result changes both ratings once it is final (FINAL, §4.9):

1. **A forfeit or a concede** is final at once and needs no `ok`; the rules take an apply from either player. So that the two pages of a match never send the same apply at once (the slower one would be refused), the clients take turns: the claimer of a forfeit applies at once; the winner of a concede sends its `ok` with the whole apply (`okAndApplyUpdate`), as in step 2; the other player applies only if nothing has come by `finalAt(claim)`, when the first may be gone. `applyDueAt()` (`match/online/result.ts`) says whose turn it is, for the match's session and for the pending lock below.
2. **Any other claim:** the claimer's opponent replays the ending. If it agrees, it sends `okAndApplyUpdate(input, TS)`: its `ok` and the whole apply in one update, since the rules read FINAL after the write. If that is refused, it writes `ok` alone and then applies. If it doesn't agree, it disputes.
3. **The claimer** waits for the `ok`, or until `finalAt(claim)`, and then applies.
4. **Both gone before that:** the pending lock brings the result home (below).

**The apply** is one update, `applyUpdate(input, TS)`. Every value follows from data the rules can read, so it does not matter who sends it:

| Path | Value |
|---|---|
| `matches/{mid}/result/applied` | `{w, da, db, by, at}` |
| `ratings/{a}`, `ratings/{b}` | the new rows, with `m` = this match |
| `history/{a}/{mid}`, `history/{b}/{mid}` | the game as each saw it |
| `rk/pair/{a}/{b}`, `rk/pair/{b}/{a}` | one more applied game of the pair today |
| `wallet/{a}`, `wallet/{b}` | SP |
| `lb/{season}/{a}`, `lb/{season}/{b}` | only for a player who is placed after this game and not ranked-banned |
| `rk/pend/{a}`, `rk/pend/{b}`, `active/{me}` | deleted, as below |

Its input is what the sender has just read: the meta and the result, both `ratings`, both `profiles/{x}/n`, both `rk/pair` rows, both `wallet` rows, `/config`, and `utcDay(serverNow())`. `rankedWinner(result)` says who won: a ruling that names a player, else the claim, else (no claim, or a no contest that is not ruled) nobody yet.

**The locks.** Deleting a lock that names another match refuses the whole update, and a player can read only its own `rk/pend` and `active`. So the caller of `applyUpdate()` and `rankedDisputeUpdate()` has to say what it knows, and the builder deletes only what must be there:

| Lock | Apply of a claim, or a match's first dispute | Apply after a ruling, or the second dispute |
|---|---|---|
| `rk/pend/{a}`, `rk/pend/{b}` | Both, if `clearPend` is true. They still name this match: pairing set both, and only an apply, a void or a dispute lets them go. | Neither, whatever `clearPend` says. The dispute let both go, and a newer match may hold them. |
| `active/{me}` | Only if `active`, the value just read, is this match. The player may be in a new casual game already. | The same. |

An admin, who holds neither lock, passes `clearPend: false` and `active: null`. (Inside `rulingUpdate()` the apply deletes no lock at all.)

**If an apply is refused,** read everything again:

- `applied` is there: done, the other player was faster.
- Something changed (another apply, a new UTC day, `/config`): rebuild and send.
- Nothing you can read has changed: send it with `clearPend: false` (each player's own client clears its lock once it sees `applied`), and then also with `banned` set for the opponent. You can't read whether the opponent is banned from ranked, and a banned player must not get a board row.
- Try five times, 1, 2, 4, 8 and 16 s apart. After that leave it to the next start.

**The pending lock brings a result home.** On the first online start, after the `active/{me}` check of §6.10, read `rk/pend/{me}`. If it names a match, read that match and go by its result:

| The match has | Do |
|---|---|
| `applied`, a void or a dispute, or no meta | Delete the lock. |
| a final claim | Apply it when it is your turn (`applyDueAt()`, step 1): at once, or at `finalAt(claim)`. |
| a claim that is not final, made by the opponent | Replay it, and confirm or dispute, as in step 2 above. `active/{me}` may be gone already, so this lock can be the only trace of a claim you still have time to dispute. |
| a claim that is not final, made by you | Come back at `finalAt(claim)`, or when the `ok` appears. |
| no claim | It is the match of `active/{me}`: resume it (§6.10). |

If neither player ever comes back, nobody else is affected.

**Worked examples** (the tests use the same numbers):

- Alice (`a`) is rated 1250 after 14 games, with 2 wins in a row, 4 games today and a best of 1262; Bob (`b`) 1180 after 30, his last game lost. `ra - rb = 70` is in row `r19`, so `sa = 13`; `-70` is in `r13`, so `sb = 19`. Bob wins: `da = -19`, `db = 19`. Alice goes to 1231, 15 games, streak -1, 5 games today; Bob to 1199, 31 games, streak 1. Alice gets 10 SP, Bob 10, and 30 more if it was his first win of the day.
- Carol has 3 games, Dave 40, so `pl` is true. Whoever wins, neither rating moves; both count the game, and only Dave has a board row.
- Erin, rated 110, loses 16: `db` or `da` says -16, her rating stops at 100, and her history says -10.

### 6.13 Challenging a friend

`src/net/challenge.ts`, one for the page (`createChallenges()`), because a challenge goes on while the player walks through the game; `ownChallenges(client)` gives it to the screens.

1. **Before the press.** `obstacleOf()` says what stands in the way, from what the page knows: challenges are switched off, the other one is no friend, this player plays, searches or has a challenge out, the friend is offline, in a match or searches, or was challenged a moment ago. It is there to say so on the button; the rules check all of it again (§4.20). **A game against Willow is not in the way.** An account that goes to her from the lobby and has friends keeps its connection there while challenges are switched on, and its presence says `st: 'willow'` (`atWillow()`), or `queue` while it searches meanwhile. The challenge comes up over her board, and a yes ends that game.
2. **Challenge:** `onDisconnect(chal/{me}).remove()` and then `update(ref(db), challengeUpdate({from: me, n, to, day, rate}, TS))` right behind it, through `limitedAct()` (SOCIAL.md §6.2). The server takes things in the order in which they were sent, so the row never stands there without what removes it. While it is out, the page holds its connection (`retainOnline()`).
3. **Wait:** follow `chal/{me}` for the answer, and `presence/{to}`. A mid in `r`: open that match. `-`: the friend said no. The friend offline or in a match for longer than a connection takes to blink (5 s): give up. No answer: give up a second after `challengeMs`, since a yes in the last moment is still on its way. The row is gone without the page having taken it away: it went with the connection (step 5), or the player searches now, here or on another device.
4. **Give up** (or take back): delete the row, wait for the answer, and only then read `active/{me}` and that match's meta: a yes that the server took before the delete has made a match, and it counts. The two clients can't know who was first; the server does.
5. **The connection is gone:** so is the challenge. The server removes the row, and the SDK plays the same delete on the page's own copy at once. The page says so, and it looks as in step 4 when the connection is back, for at most `noShowMs`: the friend's yes may have been faster. So the match can open after the page has shown an end.
6. **The friend** follows the challenges to them for as long as the page has a connection, has a username and challenges are switched on, and offers each one until `at + challengeMs`. **Yes:** end an own search first (`mm.cancel()`), then `mid = push(ref(db, 'matches')).key` and `update(ref(db), acceptChallengeUpdate(mid, me, from, TS))`. Both go to the match (§6.3). A refusal needs one more look at `active/{me}`, because the answer of a first try can have been lost with the connection, a second device can have been faster, or somebody whom this player had challenged has said yes at that moment. **No:** `declineChallengeUpdate(from)`.
7. **A friendship that ends** takes the challenge between the two with it. The client that removes or blocks the friend says no to theirs and takes its own back (`partWith()`); the rules would refuse the yes.
8. **Two friends who challenge each other** have both said yes: the smaller uid accepts the other's challenge at once, the other one after 1.5 s if nothing has come by then. The locks let only one of the two through.
9. **While an update of its own is unanswered,** the SDK shows the page its own copy of it (§6.2, step 2): `active/{me}` and the match of a yes that is about to be refused. So a lobby shows no "Match in progress" while a yes is on its way.

## 7. What the engine must guarantee (for `rng`, `reduce-a`, `reduce-b`, `match-core`)

- **Genesis:** `createInitialGameState(mid, meta.a, meta.b, {seed, now: meta.at, cfg: onlineGameConfig()})` (`CreateGameOptions` of `engine.ts`; `seed` from §6.4). Card ids run `c0`…`c63` for `a` and `c64`…`c127` for `b`. `cfg` is part of the state and its digest, so both peers must use exactly `onlineGameConfig()` (§3), and tests pass `onlineGameConfig(TEST_LIMITS)`.
- **S0:** apply `selectAncient` for `a` with `ctx = {now: anc[a].at, online: true}`, then for `b` with `{now: anc[b].at, online: true}`. Always `a` first. Both picks happen before the log starts, so the `pregame` pending kind and its abort never occur in an online log; the handshake's `void noancient` replaces them. The game begins in the first player's `play1` (§8).
- **Replay:** action `n` is applied with `applyAction(state, meta[E.by], action, {now: E.at, online: true})`. `applyAction` runs `parseAction` first.
- **The first step of a turn:** online the move that ends a turn also takes the next one through `replenish`, because nobody acts in it (§8): the next turn begins in `draw`, with the cards drawn. So no state of an online log stands in `replenish`. Against Willow the game stops there for a second, for the eye.
- **Timeless digest:** `h` = `digest(state, {timeless: true})` (`game/digest.ts`: drops `startedAt`, `clocks` and the deadline's times: `at`, `since` and `from`; the rest of the deadline stays in), for the start marker and every move. The writer computes `h` and `toAct` before the server assigns `at`, using its `serverNow()` estimate, while peers replay with the server's `at`; the clocks and the deadline worked out from `ctx.now` therefore differ by the latency between them, and only a digest without them can agree. `toActOf()` must not depend on `ctx.now` either. Legality may depend on `ctx.now` only through the `claimTimeout` deadline gate (the reducer's only use today), and the replay keeps `turnGraceMs` of margin beyond it. What a claimed timeout does, a loss on time or the default, depends on the entries before the claim and their times, and never on the claim's own time, because its writer signs the outcome in `h` before the server stamps it (§6.8).
- **toActOf(state):** `''` when the state has a winner; otherwise the single actor of `getPending(state)`. While the game runs online, `getPending` names exactly one actor (every post-start kind has one).
- **Turn ownership:** online (`ctx.online`), once both Ancients are chosen, the reducer refuses every action whose actor is not `getPending(state).actors[0]`, with the reason `it is not your turn`. The exceptions are `concede`, `claimTimeout` and `claimAbandon`, which keep their own gates (rules 2–4 of §4.7). The check comes after the action's own gate, so a move that is illegal anyway keeps that gate's reason. The moves that need no priority (a landscape's sacrifice, three cards for one, the ritual zone's, a held ritual target) are therefore available online only while that player is `toAct`; against Willow they are open at any time.
- **A choice that is owed** (`GameState.pendingDiscard`, `pendingRecycle`, `PlayerGameState.needsNewAncient`; `owedChoice()` in `game/pending.ts`): until it is made, the player who owes it may only make it (`discard`, `recycle` after a Cavern of the See, or `reselectAncient` after a Grow or for a Cancel), `concede`, `claimTimeout` or `claimAbandon`. While a card of the other player's hand is chosen, that player too may do no more than the last three, against Willow as well: the hand stays as it is. The same while the other player chooses a new Ancient: the game waits for that, wherever it stands and whoever has priority, and goes on from there with the same priority (version 10). Of two new Ancients the turn player's comes first. In a final-blow window nobody chooses one. `claimAbandon` is accepted in every state where `concede` is, a choice owed by either player and a final-blow window included; it is refused only before both Ancients are picked (§6.9). Its window stays the rules' (rule 4 of §4.7: the opponent's match presence off for `abandonMs`).
- **A final-blow window** (`GameState.finalBlow`, §8), in both modes: while a window is open the reducer accepts only the final blow's moves. The striker may harvest (`sacrificeLandscape`), cast an Ignite or Spike from its hand at the opponent (`playCard`), and pass (`passPriority`; on the window's empty stack the pass is the decline). The opponent may act only once it holds priority, after the striker's pass, and then only cast an Ignite or Spike at the striker, harvest while it is below 1 WP, or pass. Every other action is refused, except `concede`, `claimTimeout`, a choice that is owed and, online, `claimAbandon`, which stay open to both players under their own gates. The window's gate comes right after the gate of an owed choice, before the action's own gate; a move it lets through still needs that gate (priority, for instance) and, online, turn ownership.
- **The clocks** (online only; `game/clock.ts`, §6.8): `cfg.clock` holds their limits, and a game whose `cfg` has none has no clocks: games against Willow. They begin once both Ancients are chosen. After each move of the pending player, each claimed timeout and the move that ends the game, `withClocks()` takes the time of the wait that is over from the clocks of the player who was asked, gives both a full turn clock when a new turn has begun, or else adds what the move and the step add, and sets the next deadline (`computeDeadline()`). `clocks[uid]` is `{used, length, rope, quick, extra, game, idle}`: what is used of the turn clock, and how long it is with the time added; whether the rope has shown in this turn of theirs; the turns without it since the last extra time, and the extra times left; what is used of the game clock; and how long they were asked since they last answered by themselves. All of it depends on `ctx.now`, so the timeless digest leaves it out. Both peers count from the same server times, so they agree all the same.
- **Ending:** the reducer sets `winner` and `endReason` (§6.7); an online log never ends with `aborted`.
- **Events** (`game/events.ts`): each accepted action returns its events in a fixed order: `log` (the lines it appended), `popup` (the ritual popup it raised), `timeout` (one per idle player of a claimed timeout, with the pending kind), `gameOver` (`winner`, and `why` = `endReason`). Peers derive the same events from the same action, so each client shows them once per seq.
- `GameState.seq` is the reducer's own counter and need not equal `head.seq` (the two setup picks advance it).
- No `Math.random`, `crypto.randomUUID` or `Date.now` on any replay path.

## 8. The rules, and what is different online

A game against Willow and an online game have one set of rules: every move has one check, in its handler (`game/actions/`), and the engine carries out what the handler lets through. An online game (`ctx.online === true`) differs only in what comes from two people playing it over a network:

1. **Turn ownership.** Only `head.toAct` moves, except `concede` (any time), `claimTimeout` and `claimAbandon`. The moves that need no priority are available online only while you are the pending player. The reducer enforces this (§7), and replay checks the writer of every entry (§6.6 step 3).
2. **Losing on time and abandon** exist only online (§6.8, §6.9). A present player may claim abandon while it owes a choice too (§7).
3. **Ancient picks** happen in the handshake, simultaneously, within `ancientMs`; without a pick a casual match ends as no contest, and a ranked one is lost by the player who didn't pick (§4.9).
4. **Time:** online both players have clocks, by the server's time (§6.8); local pause and breakpoints do not exist there. Against Willow each decision has 30 s.
5. **The first player** comes from the joint seed.
6. **The action budget** exists only online (§4.7).
7. **The first step of a turn** takes no time online (§7).

**Steps and priority, as in Magic** (version 8, the owner's rule of 27 Dec 2026: "make the priority exactly like magic in phases and steps"):

- **The steps** of a turn, in this order: `replenish`, `draw`, `play1`; in combat `pre` (before the attackers), `attackers`, `attacked` (after the attackers), `blocks`, `pre-damage` and `after` (after the damage); then `play2` and `end`. Without a being that can attack there is no combat, without an attacker it is over after `attackers`, and `blocks` is left out when nobody can block. A being that lies in the ritual zone could, once its player has taken it back (`anyBlockPossible()`).
- **A step ends after two passes in a row.** The turn player has priority first in each step. Their pass hands it to the other player, and once both have passed with nothing done in between, the next step begins, or with cards on the stack its top card resolves (`GameState.passedBy`, `actions/priority.ts`).
- **Anything else a player does begins a new round of passes** (`freshRound()` in `game/engine.ts`), also what needs no priority: a pass from before it no longer counts, and priority stays where it is. Whoever casts a card keeps priority, and may add another one before they pass.
- **Beings and landscapes are played in one's own play phase, with nothing on the stack** (`mainActionError()` in `actions/plays.ts`), as the abilities of the play phase are used. So a being is always the first card of its stack, and nobody plays their tenth landscape over a card that waits there. Spells can be cast whenever their player has priority.
- **Three steps are one player's alone** (`isOnePlayers()` in `game/rules.ts`): `replenish`, the turn player's choice of the attackers, and the defender's choice of the blockers. Nobody casts or uses anything in them, nor while the damage choice is open, and they end when that player is done. So the Insects of a Nest of Swarm have to come before the blocks: after the attackers at the latest.
- **`advancePhase` and `endTurn` are the turn player's pass** on the empty stack, and are refused while the stack has cards. `endTurn`, outside combat, goes to the `end` step first and passes there, so the other player may still act before the turn ends. In `replenish`, where only a game against Willow stops, the draw step comes first: nobody goes without their card.
- **The damage choice comes before the last answers.** Once the blocks are final, and an attacker with power goes unblocked, its player says whether that damage adds up or multiplies (`chooseDamageMode`, kept as `GameState.damageMode`). Then both may act (`pre-damage`), and only after two passes is the damage dealt, by whatever still attacks and blocks then.

**The course of a turn** (20 Dec 2026, after the rules on the website):

- **Drawing.** In the draw step both players draw a card, the turn player first. Nobody draws in the first turn of the game, which begins in `play1`.
- **A being is ready at once:** it may attack in the turn it came.
- **Three turns without a landscape.** At the end of the player's third turn in a row in which they have played none, the first landscape of their deck comes into play, exhausted. With none in the deck nothing happens.
- **Three turns without a card cast.** At the beginning of the next one the player draws a card more. Cast is whatever goes onto the stack, a being too, and a spell that a ritual pays for.
- **Three ways to win at the edge of a turn.** The first two are looked at for the turn player alone. At its beginning, before the cards stand up: one of each permanent of the deck in play (the landscape and the six beings) and one of each of its four spells in the yard wins (`everyKind`). At its end: an empty deck wins (`deck`), and after that having no landscape in play loses (`noLandscapes`), for either player, but only for one who has had one; when that is so for both, the turn player wins (version 8, the owner's rule of 26 Dec 2026). The landscape that comes after three turns comes before both.
- **Three cards for one.** `discardThree` puts three cards of the hand into the yard and draws one, at any time.

**Cards, prices and steps:**

- **Own cards.** Every card id in an action must be in the acting player's own zones as that action requires. Only `recycle` names a card of the opponent's hand.
- **Targets.** A card that takes a target needs one that fits: an Ignite, a Spike or Smoldering Volcano the opponent or any being in play, one's own included; a Cancel a card on the stack. Any other card is refused with a target. A studied spell needs the same target as from the hand.
- **In play** is also what lies in the ritual zone, until its ritual happens: such a being can be hit or taken, such a landscape counts and can be destroyed, and both stand up with the others. They can't attack, block or pay.
- **A Wasp's second price** (`pay`) is part of the play: a card of the hand, a third landscape that is exhausted, or a landscape that is given up, for no WP (an exhausted one, also one of the two that were just exhausted for the Wasp). Without it the Wasp is refused, Willow's too.
- **A block can be taken back.** Until `finishBlocks` the defender may take back the blocks of their beings (`withdrawBlockers`): each stands in its place again, and its attacker goes unblocked unless another being blocks it. One that doesn't block is passed over; at least one must change.

**The stack, Cancel and Ancients** (19 Dec 2026):

- **One card at a time** (version 8, the owner's rule of 27 Dec 2026). Two passes in a row resolve the top card alone. The win check follows (below), and then both may act again before the next card, the turn player first (`resolveStack()`). Only the stack of a final-blow window resolves in full.
- **Cancel takes the card it names.** `target` is the id of a stack entry (`StackEntry.id`), and the Cancel's own entry keeps it. When the Cancel resolves it takes that entry off the stack, wherever it lies by then, and the card goes to its owner's yard unresolved; WP already paid is not refunded. The history of the stack keeps which Cancel took it (`StackPlay.takenBy`), for the stack ritual. If the entry has left the stack by then, the Cancel does nothing.
- **It needs a card to take.** On an empty stack a Cancel is refused and stays where it was. The target is required and must be on the stack.
- **Its ritual** (it also exiles the opponent's yard) needs five cards in its player's yard besides the Cancel itself, which lies there already when it resolves. The card it takes goes to the yard after that.
- **A Cancel for a new Ancient.** `exileCancel` puts a Cancel of the hand into the exile for what casting it costs, and its player chooses a new Ancient (`reselectAncient`) before anything else happens, which takes the place of the one on the table, if there is one. It needs priority, does not go onto the stack, and nobody may answer it.
- **Using an Ancient is giving it up.** It leaves the table for the pile outside the game, from where a Grow or a Cancel can bring it again. Whoever holds priority may use theirs in every step in which a card can be cast, and over cards on the stack.
- **Nobody answers an Ancient.** The player who used it keeps priority, and a new round of passes begins, as after anything they do. The same goes for an exiled Cancel.
- **Ignites add up.** Each Ignite deals 1 more for every other Ignite cast since the stack was last empty, one that has resolved already included, that no Cancel has taken or will take. What the Cancels still on the stack will take is worked out when the Ignite resolves, from the top down (`foreseenPlays()`): every Cancel not itself taken by a Cancel above it takes the entry it is aimed at. A countered Ignite does nothing, so it adds nothing to the others either.

**Rituals, abilities and damage** (20 Dec 2026, after the rules on the website):

- **Study** needs only priority, so it is an answer too, also in the opponent's turn. The spell goes onto the stack like one from the hand (`StackEntry.studied`), and can be answered. Its price is cards in play that are worth its cost together, no more and no less: a being counts its power, a landscape 1. Its caster also takes twice the cost as damage, at once. When the card leaves the stack, resolved or not, it goes into the exile instead of the yard. A blocking being can be given up for it: it deals no damage then, its attacker stays blocked, and that block can't be taken back.
- **The ritual zone** needs no priority (§7). In its player's own turn a card goes in if it fits the next place of a ritual, in the opponent's turn only for two permanents of one name. A card that is taken back returns as it was, tapped or not and with its damage.
- **A ritual waits to be formed.** Once the cards of the ritual zone make up a ritual, it waits there until its player forms it: `ritualForm`, in their own turn, makes it happen, and its spells cost their WP then (a ritual's Ignite when its target is chosen). Until then its cards can be taken back, and it waits into later turns too. Two permanents of one name are given up for a card with `ritualDraw`, in either turn; longer rituals begin with two landscapes too. Flock Control asks besides for a being of the opponent's in play: until there is one, its two flyers make up no ritual.
- **Three beings of one name.** An Ignite or a Spike that its player casts in their own turn at one of at least three beings of one name that the opponent has in play hits all of them but that one, which takes no damage.
- **A spell costs its WP in a ritual too.** The Ignite of Ignite Surge and Primal Ignite is paid for when its target is chosen (`resolveRitualTarget`); without a target it costs nothing, and the cards of the ritual stay in the yard. Void Cancel, the Cancel that exiles the opponent's yard, is paid for at once. The card that completes such a ritual is refused as long as its player can't pay.
- **Misty Isle** prevents all damage for the rest of the turn it was used in (`GameState.mistTurn`): in combat, and of spells, Ancients, rituals and Study. A spell can be cast all the same, and costs what it costs.
- **Last Breath** needs only priority. It exiles its player's yard, sets their WP to 1, and prevents all damage from then until the turn ends, as Misty Isle does and by the same field (version 8, the owner's rule of 26 Dec 2026): also of what lies on the stack already, and to both players. What is paid is no damage, so whoever pays their last WP afterwards still loses. In a final-blow window it is refused.
- **Cavern of the See** lets its player look at the opponent's hand and then choose a card of it (`recycle`; nothing is owed when that hand is empty). The card goes into its owner's deck, which is shuffled, and its owner draws a card.
- **Grow** does all it says as it resolves (version 10): its landscape comes into play, and then its player chooses a new Ancient (`needsNewAncient`, the wait `newAncient`), in either player's turn and whatever still lies on the stack. The game waits for that choice, and only then both may act again and the next card can resolve. So the new Ancient can be used before the card under the Grow resolves, and the old one can't be used any more. Only the two Grows of an Ancient Stasis wait: Grow, Grow, one from each player, one right after the other, neither of them taken by a Cancel, and neither's player asked for the new Ancient yet (`StackPlay.asked`). Of three Grows in turns these are the first two. The ritual may still stop these two. Their choice comes with the card that breaks the Stasis, or when the stack is empty, if another ritual came before it. Every other Grow of the stack brings its Ancient as usual, and each Grow asks once. A Grow brings a new Ancient also when no landscape is left in the deck. A player's second Grow in one turn costs twice its price, the third three times (`PlayerGameState.castThisTurn`).
- **Stack rituals come after the stack** (version 7, the owner's rule of 24 Dec 2026): only once the last card has left the stack does the stack ritual happen that the cards cast since it was last empty complete, one right after the other, by either player (`findStackRitual()`). At most one happens for one stack, the first in the order of the list. A move raises one message per ritual, in order (`pendingRitualPopup` holds them, `ritualMessages` splits them; the reducer emits one `popup` event each).
- **A countered card breaks a stack ritual** (version 8, the owner's rule of 27 Dec 2026), unless the Cancel that took it is a card of the same ritual. Grow, Cancel draws a card for each player also when that Cancel takes that Grow. In Grow, Grow, Cancel the Cancel takes the second Grow from outside, so Ancient Stasis fails: the first Grow brings its new Ancient as it resolves, and the second Grow and the Cancel draw a card for each player.
- **Flame Wave** (Ignite, Ignite, Grow) works only once the player it would hit has played three landscapes from their hand (version 11, the owner's rule of 1 Jan 2027; `PlayerGameState.landscapesPlayed`, `FLAME_WAVE_LANDSCAPES`). Landscapes from the deck don't count, those that have left play since do, and what its caster has played makes no difference. Until then the three cards do what they say and nothing more, and the next ritual in the list that they complete may happen instead.
- **After the ritual** comes STACK WAR: once five cards have lain on the stack together, whoever played the last card before it was empty draws one (`stackWarPlayer`). Then the new Ancients: of the card that resolved last, if it is a Grow, and of every Grow whose choice had to wait, but not of the two that an Ancient Stasis stops.
- **Double Cancel Spike:** after the stack, both Cancels are free: what each of them cost (`StackEntry.paid`) goes back to whoever paid it; and the Spike deals 2 more, at its target if that is still there (a being in play, or the player), but nothing when the Spike was cancelled. The 2 more are judged as any damage is (a zero opens a window or ends the game). A payer at 0 WP is judged when the last entry leaves the stack, before the ritual, so its refund does not save them.

**The win check and the final blow** (the owner's rules C3 and C4, and the owner's 0 WP rules, 3 Dec 2026):

- **Hitting zero.** Paying your last WP is not hitting zero: the game goes on. A player hits zero when damage leaves them below 1 WP (a spell, an Ancient, combat, Study, a ritual Ignite), even if they were already at 0 after paying, or when they are below 1 WP and the stack is empty. A payer is therefore judged as soon as the last entry leaves the stack empty, before any stack ritual or STACK WAR, or at once after a payment that does not use the stack, such as Evolve or an exiled Cancel.
- **The last card.** The player who put the last card on the stack is the player of the newest entry in the stack's history: the cards put on the stack since it last resolved in full, emptied cards included. With no such card, the turn player counts as the last.
- **The check, in order.** (The three wins at the edge of a turn, above, are no part of it: they are looked at there alone.)
  1. A winner exists, or a final-blow window is open: nothing changes. A window is decided at its end.
  2. Both players are below 1 WP: completed wins do not count. If nobody hit zero now, play goes on. Otherwise FINAL BLOW: the stack is emptied, and "priority switches" to the player who did not put the last card on the stack. That player gets the window if it can strike; otherwise the player who put the last card wins (`finalBlow`).
  3. Otherwise, completed wins, and the seat never decides (C3): ten landscapes, then Imagination (five Field of Imagination uses), each looked at for both players, so a completed win beats being at 0 WP. Two players who complete the same condition in one check are split by the last card.
  4. Otherwise, if a player hit zero now: the stack is emptied, and that player gets the window if it can strike; otherwise the other player wins (`life`).
- **Emptying the stack.** Every card still on the stack goes to its owner's yard without resolving, like a countered card. WP already paid is not refunded. The stack's history stays (the last card counts emptied cards). The stack's round of passes, its STACK WAR draw and a held ritual target go with it; opening a window also drops a pending combat damage choice.
- **Where play stops.** A zero during the stack's resolution stops it there (a payer's, when the last entry leaves the stack empty, included), and so does a completed win (ten landscapes, or Imagination): no further entry resolves, and the resolution's own last steps (the stack rituals, the STACK WAR draw, the history clear and its priority reset) do not run. At a zero the rest of the stack is emptied with its passes (above), and a window gives the striker priority with a fresh round; under a completed win the cards stay on the stack unresolved, and so does its round of passes. After the last card only the Double Cancel Spike's 2 more can bring a player to zero; such a zero stops the resolution's last steps in the same way. A stop that ends the game reopens no priority: the turn player holds it, over the passes the stop left. The same goes for the end of a window (below).
- **The final-blow window** (`GameState.finalBlow = {uid, both}`: `uid` is the striker; `both` is true when the opponent was below 1 WP too when it opened). It opens only when the striker can leave the opponent below 1 WP with Ignites or Spikes from its hand, paid with its WP plus the landscapes it harvests (+1 WP each). The striker holds priority and keeps it after each of its blows, so nobody can respond, and it may cast several before it passes. Its pass on the window's empty stack declines, and so does a claimed `finalBlow` timeout (§6.8). After the striker's pass the opponent may only race it (§7): cast an Ignite or Spike at the striker, harvesting to pay only while it is below 1 WP, after which the striker gets priority back; or pass. Once both have passed, the window's stack resolves in full, last in first out, with no zero check, no stack ritual and no STACK WAR; its Ignites add up as on any stack, but only those of the window count.
- **The window's decision**, on the decline or once the window's stack has resolved: an opponent at 1 WP or more that was not below 1 when the window opened wins (`life`); otherwise the player who put the last card on the stack wins (`finalBlow`). The striker's own WP never counts.
- **C3 kept for landscapes.** A tenth landscape that lands while its player is at 0 WP still wins, unless the opponent is below 1 WP too (step 2). A Grow still on the stack when someone hits zero is emptied with the rest.
- **Imagination needs at least 1 WP.** The fifth Field of Imagination use is refused below 1 WP; uses one to four are unchanged.
- **The ritual zone and the ten landscapes (C4).** The landscapes in the zone count among the ten, because they are in play. So taking one back completes no win, and `ritualRemove` runs no win check.

Every client of this version decides winners this way. One that doesn't would disagree on that move's digest, and the match would end as no contest (§6.6).

## 9. Client storage and the debug log

- `SECRET_STORAGE_PREFIX + mid`: the commit secret (64 hex). Written before the commit; deleted once the match has a result.
- `SECRET_AT_STORAGE_PREFIX + mid` (`storage.ts`): the `meta/at` of the match that secret was made for, written and deleted with it. A secret without it, or with another match's, is never committed (§6.4 step 1); once committed, the secret is checked against the commit alone.
- `DEBUG_STORAGE_PREFIX + mid`: a JSON debug log saved when a match ends as no contest; the newest `DEBUG_LOGS_KEPT` (5) are kept. Fields: `v` (PROTOCOL_VERSION), `mid`, `me`, `savedAt` (local ms), `why`, `seq`, `meta`, `setup`, `head`, `actions` (raw, as read), `presence`, `result`, `digests` (this client's digest per seq), `userAgent`. Also logged with `console.warn('[scape] no contest', …)`. The log stays on the device. What an admin sees of a dispute is its record and the match itself (§4.13); a record that could not be written is written at the next start, from this log.
- `DEVICE_ACHIEVEMENTS_KEY` (`src/net/achievementRecord.ts`, written by `src/net/achievements.ts`): the player's achievements as every screen shows them, and the games against Willow, `{of, got, willow, willowGames, willowPast, combat}`. `got` holds the id of each unlocked one with its proof, as in `ach/{uid}` (§4.15); `willow` counts the games won against Willow and `willowGames` those played to their end, won or lost (a record without it counts its wins as its games); `willowPast` holds the last `PAST_RING` of them, oldest first, each `{r, a?, b?, t, l, at}` as in `past/{uid}` (§4.18) with `l` counted from the start of the game; and `combat` is the most damage in one combat. `of` is the account it belongs to, null for a guest: the rows of an account are copied in when it is opened here, what the record has and the database lacks is handed in, and what another account left here goes. Emptied by Sign out and by going on as a guest.
- `DEVICE_SKIN_KEY` (`src/net/skins.ts`): the card back (§4.16) of whoever plays in this browser, `{of, skin}`, so that every game has it, also one against Willow without a connection. `of` is the account whose profile this is a copy of, null for what a guest has made; `skin` is null for the game's own. Emptied as the achievements are.
- `DEVICE_PLACEMENT_KEY` (`src/net/placementRecord.ts`): the placement game against Willow that this device plays (§6.12), `{of, at, start, end, how}`: the account it counts for, the time of its ticket `rk/wt/{of}/at`, when it began and ended here (null until then), and how it ended, `won`, `lost`, `conceded` or `left`. One at a time: a new game takes its place, the lobby counts it or lets it go, and the record of another account stays for that account.
- `DEVICE_LINEAGE_KEY` (`src/net/lineageRecord.ts`): Willow's lineage of the account that plays here (§4.19), `{of, on, v, e, dirty}`: whose it is, whether learning is on, the version of `lineage/{uid}` it is in step with, the lessons by slot, and the slots changed since, to be written. Willow plays it only while it is on and `of` is the account of `DEVICE_ACHIEVEMENTS_KEY`, so a guest in the same browser plays her as she is. Emptied as the achievements are.

## 10. What this guarantees, honestly

**The rules guarantee, in every match:** who wrote each record (`by === auth.uid`, participants only); consent to pairing (both queued, unclaimed, online, neither blocking the other, or one of them challenged the other, a friend, less than a minute before the other's yes; one active match each); that no match takes an id under which either of its players has a history row or a dispute record; write-once move order (seq + 1, action and head in one update, frozen once any result exists); turn ownership (only `toAct`, except concede, timeouts `turnGraceMs` after the last move or the end of a game clock, and abandon after `abandonMs`); that nobody plays on once their game clock, by the times in the head, has been over for `turnGraceMs`; at most `maxActsPerPlayer` actions each; server-time stamps and every deadline but the turn clock's; that a game-over claim arrives only with its ending move, that a win by the game clock (`time`) is a true one by the times in the head, and that a forfeit claim really timed out; that a result becomes final only through a forfeit they checked, a concede, the opponent's consent or `disputeWindowMs` without a dispute, and then stays final; sizes and shapes of every write.

**And in ranked play:** that only an account with a verified inbox of its own plays; that the ratings and stakes of a pairing are the true ones, and the caps hold; that ratings, history, SP, pair counts and the board change exactly once for each final match, by exactly the table's amounts, with placement and the floor applied; that every disputed game is recorded and counted; that every ruling, review and changed count leaves a log entry nobody can edit; that an admin who plays names no winner of its own match, rules on no dispute it raised itself, and lowers its own count only by ruling on such a match; that an achievement shown by ratings, days or a match was earned; that nobody spends more SP than it has earned; and that no client can make anyone an admin.

**The peers guarantee** (an honest opponent who is online): every move is legal, both states agree (digest), `toAct`, the times in the head and the claimed winner are right, a player's time is up when the other one claims it, and nobody plays on without any, the reveal matches its commit, and the start state is right. A violation ends the match as no contest with a debug log, and in a ranked match waits for an admin's ruling.

**Not guaranteed:**

- **Hidden information.** Either player can derive both hands and the deck order with DevTools, in ranked games too; the honest UI hides them. Only a paid server dealer fixes this. The Ancient pick is not secret either (not commit-revealed). Nobody can tell whether a player asks a program for moves.
- **A false `game` or `afk` claim while the opponent is away** for longer than `disputeWindowMs` becomes final. The claimer could have claimed `abandon` by then.
- **Farming and win trading.** Placement, the rating gap, the caps and one account per inbox make it slow, not impossible: addresses from alias services count as separate inboxes. The top of the board needs an admin's eye.
- **Wasting a player's time.** A staller can use up their game clock, `gameClockMs` (15 minutes) in a whole game, and a turn clock at a time: 61 s in a turn of their own and 45 s in one of the other player's, more with what is added. A changed client that doesn't claim its own timeouts can hold a turn for longer, by a move every 15 s, but only out of the same 15 minutes, and then it has lost (§6.8). Pausing a chosen player's ranked play costs a griefer three accounts, each with its own inbox.
- **Seven of the achievements** (`REPORTED_ACHIEVEMENTS`, §4.15) are the player's own word. They unlock looks only: parts of a card back (§4.16).
- **Placement games against Willow** (§4.12) are the player's own word: the rules check that the game began from a ranked search nobody had paired, in placement, and count it once, but they never see the game. Ten such games place a player at its rating without one real opponent, and a second account gets placed as fast. They move no rating, win, loss or streak, bring no SP, cup points or achievement about ranked games, and are counted in `g − w − l`.
- **Willow's lineage** (§4.19) is the player's own word: a player can put any well-formed lessons into its own row. They change only that player's own games against Willow.
- **Floods.** The rules can't limit reads: a script can burn the Spark download quota. 100 connections is Spark's cap. What one player sends to everybody is limited: one write that leaves its lobby row online and one casual join every 2 s (§4.1, §4.2), and one update with sign-ups every minute (§4.17). That counts per player, and guests are free; a sign-up takes an account.

## 11. Changing this contract

- Code and document change together. The doc-sync test fails if the constants, vocabularies, paths or `/config` values drift from the code, or if a new export is not mentioned here.
- Bump `PROTOCOL_VERSION` for any incompatible change: paths, keys, shapes, encoding, rules, or anything that changes how a log replays (engine rules, RNG consumption, ids, digest). Old and new clients then never pair. Until the first online release, a rule change that alters replay can stay at the current version, because every client of that release carries the same rules; from the first online release on, every such change bumps `PROTOCOL_VERSION`.

## 12. Open risks (from the spikes)

| Risk | What it means here | Guard |
|---|---|---|
| Emulator vs production | The rules facts of §1 were verified on the RTDB emulator only. The Auth emulator is a reimplementation, so what a token says right after a guest has linked an email or an account has verified it is the least certain fact. | Re-check in the launch smoke test with two real accounts (VERDICT-P1 lists what to check once in production); fallback for `ACCOUNT`: `auth.token.email != null`. |
| Silent network drops | Not tested on the emulator. The server fires onDisconnect only once it notices the dead connection. | `abandonMs` counts from the fire time; a missing or stale presence never allows an abandon claim. |
| Silent onDisconnect drops and late fires | A fired write that fails its rules is dropped without notice; a late fire from a dead earlier connection can mark a reconnected player offline. | The offline part of a presence write needs nothing that changes during a session (inside the lobby row's gap only its `at` is dropped, §4.1); clients self-heal their own presence (§4.1, §4.6). |
| Rules size | The emulator enforces no limit, and one huge expression crashed it on 3 Dec. Firebase documents 256 KiB for rules. The spike's draft of all Phase 1 rules is 107 KB, its largest expression 6.7 KB. | The generator asserts the whole file < 256 KiB and each expression < 16 KiB, and never PUTs oversized rules to the shared emulator. |
| Rulings are new in a client | The admins' desk writes rulings with `rulingUpdate()`, tested on the emulator with the real rules and in one browser suite (a ranked cheat to the applied ruling). It writes each `rk/dz` count as read minus one, so a first dispute of another match that lands between the admin's read and the ruling is overwritten, and the count ends one too low. | The security review. `increment(-1)` would close the race but can't stop at 0. |
| A change of the limits | The limits of the clocks are part of the start state and of every digest, and the replay checks `turnGraceMs`. So a build with other limits can't replay older matches: the replay model refuses them ("other timers"), and two builds with different limits can't play each other. | Bump the protocol version with any change of the limits, or store them in the meta. |

## 13. Left to Phase 2

- Rematches, recent opponents, quick-chat phrases.
- Changing a username; a user lookup, general bans and a rating reset for admins.
- A list of casual games; history holds ranked games only.
- Commit-revealed Ancient picks. Hidden information needs a paid dealer, only if the owner asks.
- Desktop over `app://`, if the packaged `file://` app can't go online.

Chat, friends, direct messages, blocks, reports, mutes, ranked bans and the moderation log are in `docs/multiplayer/SOCIAL.md`.

## 14. Changelog

- **v1, Thu 3 Dec 2026** (`contract` agent): first version, updated the same day with the rules spike's verdict (GO): its verified facts replace the provisional spike caveats; the action log uses `s` + 6-digit keys (`actionKey(n)`) instead of integer keys; rule prose guards possibly-missing data with `exists()`; presence states the onDisconnect re-check, silent drops and the client self-heal. Changes from D2: Phase 0 is casual only (no ratings, no `/config` reads; limits hard-coded); a start marker at head seq 0 written with the second pick, so every move follows the same turn rule and the first move's timeout is rule-checked; no queue heartbeat and no rating `r` in queue entries; Ancient picks carry `at`; `noancient` is a no-contest void (D3 R7) and a `maxseq` void exists; the ending move and its claim go in one update, and FINAL needs the opponent's ok, their absence for `abandonMs`, or `confirmMs` while they are online (the critique's fix); concede, timeout and abandon claims are cross-checked against the ending action's type; `turnMs` 45 s is split into the shown 30 s plus 15 s of grace; the action type at `actions/{key}/t` uses this vocabulary's names (`claimTimeout`, not D2's `timeout`) and is up to 32 characters; presence carries the guest name. Reconciled the same day with the engine branches, whose behaviour wins: the replenish and draw timer is `earlyMs` (10 s, `defaultGameConfig(true)`), not `turnShownMs`; `END_REASONS` and `claimWhyFor()` follow the reducer's `endReason`; §6.8 follows the reducer's pending kinds, defaults and AFK counting; `claimAbandon` is refused before both picks; the seed is 16 bytes (`rng.ts`); `h` is the timeless digest; genesis carries no `v` field.
- **v1, Thu 3 Dec 2026** (`integrate` agent): recorded what the generated rules enforce beyond the first text (`willow/tools/rules/README.md`). Every honest client already passes these, so `PROTOCOL_VERSION` stays 1. Lobby presence accepts an offline fragment `{on: false, at}` without `n` or `st`, because the emulator checks an armed `onDisconnect().update()` child by child (§4.1; match presence therefore arms `set()`, §4.6). A `concede` or `claimAbandon` move must end the game, with its claim in the same update (§4.7). `claimAbandon` needs ABANDON_OK whoever writes it, the pending player too; a missing presence row never qualifies, and no abandon claim exists before the start marker (§4.7, §4.9). An `afk` claim cannot name the idle player as the winner (§4.9). `t` must be one of `ACTION_TYPES`, and `a` must begin with `{"t":"<t>"`, no longer a "should" (§4.8). Claims, voids and disputes exclude each other within one update too, not only on root (§4.9). `active/{uid}` may be cleared in the same update as the result (§4.3). Added `LOBBY_QUERY_MAX` (200) and `QUEUE_QUERY_MAX` (100), the query caps the rules hard-code, to `contract.ts` and §3.
- **v1, Thu 3 Dec 2026** (`fix-toact`, after the engine review): turn ownership is checked for every entry, not only at the tip. Online, once both Ancients are chosen, the reducer refuses any action from a player who is not `getPending(state).actors[0]`, except `concede`, `claimTimeout` and `claimAbandon` (§7, §8.1). Replay checks each entry's writer against `toActOf` of the state before it, and the waiting player's `claimTimeout` against `turnMs` since the previous entry (§6.6 step 3, dispute `toAct`). A false `head.toAct` that a peer never saw therefore no longer passes a resume or a catch-up. `PROTOCOL_VERSION` stays 1: nothing is deployed, and honest clients already move only as `toAct`.
- **v1, Thu 3 Dec 2026** (`fix-mm`, after the lobby review): a new limit `queueMaxAgeMs` (600000 ms; test 10000): anyone may delete a queue entry that old, whatever its owner's presence says, because presence rows need no connection and about 100 entries whose owners only claimed to be online could fill the queue query for good (§3, §4.2). Clients leave such entries out and delete them, also while the online list is capped, and a client whose entry is outside the full queue query also reads from its own position with `startAt` (§4.2 now says the query rule allows it; it always did) (§6.2 step 3). An honest player who waits `queueMaxAgeMs` is deleted and writes a new entry, losing its place. §6.2 steps 2 and 4 now spell out the own-claim watch (a claim on your entry while `active/{me}` names no match: delete the entry and write a new one) and that the local copy of an unanswered pairing update decides nothing. `PROTOCOL_VERSION` stays 1: the rules only allow more, and an honest client from before is refused nothing.
- **v1, Thu 3 Dec 2026** (`fix-engine`, the owner's rules C3 and C4 after the engine review): the win check no longer depends on the seat, and `ritualRemove` runs it (§8). Before, `checkWinConditions` looked at player1's landscapes, player2's 0 WP and player1's Imagination before anything of player2's, so one position could end either way depending on the seats; and a tenth landscape returned from the ritual zone counted only at the next move that checked, possibly the opponent's. Now FINAL BLOW still comes first, then ten landscapes, then Imagination, each for both players, then 0 WP; two players completing the same condition at once are split by FINAL BLOW's rule. Ranking Imagination above 0 WP is inferred from the owner's rule, which names landscapes. Local Willow games change too. `PROTOCOL_VERSION` stays 1: nothing is deployed, so every v1 client has these rules (the reasoning of `fix-toact` above). §11 now states that rule: until the first online release, a rule change that alters replay stays at v1; from that release on, every such change bumps `PROTOCOL_VERSION`.
- **v1, Thu 3 Dec 2026** (`fix-engine`, for `match-resilience`'s R1): a player who owes a forced discard may claim an abandoned match (§7). The reducer's discard gate let the owner of a discard only `discard`, `concede` or `claimTimeout`, while the rules let either participant write `claimAbandon` once the opponent's match presence has been off for `abandonMs`; with the owner's AFK rule holding a present player's own match-ending timeout, such a match could hang. `claimAbandon` is now accepted in every state where `concede` is; before both Ancients are picked it is still refused (§6.9). Unchanged: the abandon window (the rules' rule 4 and the abandon claim, replay's writer check, the client's timing), and the waiting player's `claimTimeout` during the opponent's discard, which the reducer already accepted from the engine deadline (`turnShownMs`), before the rules allow it at `turnMs`. `PROTOCOL_VERSION` stays 1 (§11).
- **v1, Thu 3 Dec 2026** (`zw-online`, the owner's 0 WP rules and FINAL BLOW; plan approved 11:01): a player who drops below 1 WP no longer simply loses (§8). Paying your last WP is not hitting zero; damage that leaves a player below 1 WP is, and so is being below 1 on an empty stack (a payer is judged when the last entry leaves the stack empty, before any stack ritual or STACK WAR). At a zero the stack is emptied into the yards unresolved and its resolution stops there, and the player at zero gets a final-blow window if Ignites or Spikes from its hand, paid with its WP and harvested landscapes, can bring the opponent below 1 WP: nobody responds while it strikes; after its pass the opponent may only race it; and unless the opponent ends at 1 WP or more, having been at 1 or more when the window opened, the player who put the last card on the stack wins. When both players are below 1 at once, the window goes to the player who did not put the last card (the published FINAL BLOW). The window's gate applies in both modes (§7, and §8's first line): `concede`, `claimTimeout` and a forced `discard` stay open in a window, and `claimAbandon` stays accepted wherever `concede` is, windows included (§7). A new pending kind, `finalBlow`, waits on the striker while the window's stack is empty, with the decline as its default, and no AFK forfeit happens while a window is open, one that a timeout's default just opened included (§6.8); the move that opens a window carries no claim, and the window's deciding move carries `why: 'game'` (§6.7). Also in §8: the fifth Field of Imagination use needs at least 1 WP, C3 stays for landscapes, and `ritualRemove` runs the win check only for a returned landscape that makes ten (C4 narrowed). A completed win (ten landscapes, or Imagination) stops the stack's resolution as a zero does, but the cards under it stay on the stack unresolved; after either, the resolution runs no stack ritual, STACK WAR draw, history clear or priority reset of its own (when the stop ends the game, a `passPriority` that resolved the stack at pre-damage or at blocks, outside a window, still reopens priority afterwards), and locally, when `advancePhase` resolves the stack, the phase and the turn stay where they are. The client holds its own `finalBlow` claim while its abandon claim is pending, as it holds the claim that would end the match by AFK (`match/online/deadlines.ts`). Unchanged: every vocabulary of §3 (`ACTION_TYPES`, `END_REASONS`, `CLAIM_WHYS` among them), the action encoding of §5, and `database.rules.json` (`npm run rules:check`). `PROTOCOL_VERSION` stays 1: nothing is deployed, so every v1 client has these rules (§11).
- **v2, Thu 17 Dec 2026** (`p1-contract`, Phase 1; plan approved the same day): accounts, ranked play, disputes that an admin can rule on, and three changes to what the rules accept in every match. `PROTOCOL_VERSION` is 2; version 1 was never deployed, so there is nothing to migrate.
  - **Finality** (§4.9, §6.7). Presence no longer counts: a claim is final with the opponent's `ok`, at once if it is a forfeit or a `concede`, or when nobody has disputed it for `disputeWindowMs` (3 minutes). In version 1 a loser could reopen a final claim by announcing its presence again. It replaced `confirmMs`.
  - **The head** (§4.7, §6.5, §6.8) counts each player's moves (`na`, `nb`, at most `maxActsPerPlayer`) and remembers since when `toAct` has had the turn (`ws`), so that a player can neither fill the log nor hold the turn for hours.
  - **Pairing** (§4.4) is refused when either player has blocked the other, in both modes.
  - **New:** accounts with unique usernames and one account per inbox (§4.11; lobby presence carries the username, §4.1); the ranked queue, the stakes frozen at pairing, and the rating change that happens exactly once (§4.4, §4.12, §6.12); the ranked forfeit `noancient` (§4.9); dispute records, reviews and rulings (§4.13); `/config` for everything the owner may change live, and who may change it (§4.14). Timers stay built in: they are part of each game's digest.
  - **Different from the Phase 1 plan,** each for a reason found while building: `rankedDisputeUpdate()` counts with `increment(1)`, because a player can't read its opponent's `rk/dz` (§4.12); admins may read `rk/pair` too, or they couldn't apply a game they ruled (§4.10); a lock that is gone may be "deleted", and the callers of the apply and of the dispute say which locks they know of, because one wrong lock refuses the whole update (§4.3, §6.12); nobody can dispute any more after a ruling (§4.9).
  - **The turn window is built** (`p1-window`, Thu 17 Dec 2026; §6.6, §6.8, §7): the engine's deadline, the replay and both clients follow the same two limits as the head rule. One change to the text above it was written with: a timeout that only the window allows does not count toward AFK if the player has acted in that window. `GameState.cfg` gains `windowMs` and `windowShownMs`, the deadline `since`, `windowAt` and `acted`, and the timeless digest leaves the two times out. `PROTOCOL_VERSION` stays 2: nothing is deployed (§11).
  - **The lobby's writes have a gap** (`fix-lobby`, Fri 18 Dec 2026; §4.1, §4.2, §6.2, §10): a write that leaves a presence row online comes at least 2 s after the row's `at`, and a casual join at least 2 s after the player's last one, through the stamp `rate/{uid}/q` in the same update. Going offline and leaving the queue stay free. Clients send their own changes together, a gap apart, and leave the opponent of a casual `noshow` out of their search for 30 minutes. A lock that names a match in which its player has no seat can be cleared (§4.3). A client without the stamp can't join the casual queue; `PROTOCOL_VERSION` stays 2, because nothing is deployed (§11).
  - **The stack** (Sat 19 Dec 2026; §5, §6.8, §8): a Cancel takes the stack entry it names instead of whatever lies under it, needs one to take, and counts five cards besides itself for its ritual; an Ancient's player keeps priority, so no move leads to a `respond` wait any more; blocks continue after the stack resolves in local games too. A stack entry's id has the form of a card id, so the encoding and the database rules are the same. These rules change how a log replays; `PROTOCOL_VERSION` stays 2, because nothing is deployed (§11).
  - **Pictures instead of the profile colour** (Sat 19 Dec 2026; §2, §4.1, §4.11): `profiles/{uid}/i` and `presence/{uid}/i`; `profiles/{uid}/c` is gone before anybody has used it. Nothing about matches changes, so the protocol version stays.
  - **Achievements** (Sat 19 Dec 2026; §4.15, §9): `ach/{uid}`, a new top-level name. Nothing about matches changes, so the protocol version stays.
  - **Card backs and the shop** (Sat 19 Dec 2026; §2, §4.5, §4.11, §4.14, §4.16): `profiles/{uid}/s`, `setup/c/{uid}/k`, `config/shop` and `shop/{uid}`, a new top-level name. The `k` changes nothing about how a match runs or replays, so the protocol version stays.
  - **The Saturday Cup** (Sat 19 Dec 2026; §4.14, §4.15, §4.17): `config/cup`, `config/cups`, `cup/{k}`, a new top-level name, the achievements `bronze`, `silver`, `gold` and `champion`, and the emblem `e`. Matches and the apply stay as they are, so the protocol version stays.
  - **One set of rules** (Sat 19 Dec 2026; §7, §8): a game against Willow goes through every check of an online one, targets and a Wasp's second price included, which Willow pays too. Nothing about online games changes, so the protocol version stays.
  - **The rules of the website** (Sun 20 Dec 2026; §3, §5, §6.8, §7, §8): what the website's rules say and the game did differently or not at all. Study casts its spell onto the stack, for cards worth its cost, whenever its player has priority; two landscapes in the ritual zone wait for `ritualDraw`, a new action, so the rituals that begin with two landscapes can be completed; spells cost their WP in rituals; Misty Isle prevents damage; damage can be aimed at one's own beings; Last Breath needs only priority; in the opponent's turn only landscapes go into the ritual zone, and what comes back from it is as it was; the Cavern's card is replaced by another; Grow brings a new Ancient without a landscape too; and the Double Cancel Spike's 2 damage go with the Spike. These rules change how a log replays, and the database rules know the new action; `PROTOCOL_VERSION` stays 2, because nothing is deployed (§11).
  - **Unchanged:** the handshake, the encoding of actions (§5), the log, replay and the digest apart from the turn window, and every rule of §8 about winning.
- **v3, Sun 20 Dec 2026:** a smaller move (about 93 bytes in the log instead of 143), and the rules of the website that were missing. `PROTOCOL_VERSION` is 3, because an older client and a newer one can't play each other: they write other entries and come to other states. Version 2 was never deployed, so there is nothing to migrate; whoever releases this sets `config/version/engine` to 3 (§4.14).
  - **A move is written once** (§4.7 to §4.9, §4.15, §5, §6.5, §6.6): the entry is `{by, a, at, h}`. Its number is its key, its writer is a seat instead of a uid, and its type is the beginning of `a`. The rules ask `a` for the type (`IS_MOVE`) and hold its beginning to the list of actions.
  - **A turn begins at once** (§3, §6.8, §7): the move that ends a turn takes the next one through replenish and draw, where each player's client used to wait a second and write a move for both steps. The limit `earlyMs` is gone with it, and the pending kind `early` exists only against Willow.
  - **The rules of the website that were missing** (§5, §7, §8): both players draw, and nobody in the first turn; beings may attack in the turn they come; three turns without a landscape or without a card cast bring one; three new ways to win, `everyKind`, `deck` and `noLandscapes`; using an Ancient is giving it up, by whoever has priority, so `sacrificeAncient` is gone; the card of a Cavern of the See is a move of its own, `recycle`, after its player has seen the hand; `exileCancel`, a Cancel for a new Ancient; `discardThree`, three cards for one; two beings of one name for a card, like two landscapes; a Wasp's third price; a Grow costs more each time in a turn; Ignites on one stack add up; the Double Cancel Spike gives the price of its Cancels back; an Ignite at one of three beings of a name hits the others, as a Spike did; and what lies in the ritual zone stays in play.
  - **The state** has lost the fields that nobody read: a card's `owner` and `summonedThisTurn`, the two ranks, `globalPopup`, `stackPassedOnce` and the combat step `damage`. It has gained `pendingRecycle`, and for each player `castThisTurn`, `turnsWithoutLandscape`, `turnsWithoutCast` and `hadLandscape`.
  - **Unchanged:** the handshake, the encoding of an action, the digest itself, the turn window, results and everything about ranked play, and the win check with the final blow.
  - **Past games** (Sun 20 Dec 2026, Phase 3, the lobby; §3, §4.18): `past/{uid}`, a new top-level name, where each player's page keeps its last `PAST_RING` online games, and `limits/dmnMs` and `limits/dmnDay` in `/config` for the new chats of SOCIAL.md §4.5, whose list `dml` is a new top-level name too. Matches stay as they are, so the protocol version stays.
  - **Premium** (Sun 20 Dec 2026, Phase 4, Part K; §3): `premium/{uid}`, a new top-level name, described in SOCIAL.md §4.12, and the macro `PREMIUM`. Matches stay as they are, so the protocol version stays.
- **v4, Mon 21 Dec 2026:** a countered Ignite adds nothing to the other Ignites. `PROTOCOL_VERSION` is 4, because a log with a countered Ignite and another Ignite on the stack replays to other damage. Version 3 was never deployed, so there is nothing to migrate; whoever releases this sets `config/version/engine` to 4 (§4.14).
  - **The stack** (§8): when the stack begins to resolve, which entries its Cancels will take is worked out once, from the top down, and an Ignite deals 1 more only for every other Ignite that none of them takes. Before, a countered Ignite still added its 1. A stack ritual still counts every card played, countered or not.
  - **Unchanged:** everything else: the handshake, the encoding of an action, the log, the digest, the turn window, results and ranked play.
- **v5, Mon 21 Dec 2026:** the defender can take a block back before Done Blocking, and a ritual waits to be formed. `PROTOCOL_VERSION` is 5, because a log with the new moves does not replay on a version-4 client. Version 4 was never deployed, so there is nothing to migrate; whoever releases this sets `config/version/engine` to 5 (§4.14).
  - **Combat** (§8): `withdrawBlockers {cardIds}` takes back the blocks of these beings, in the blocks step, by the defender holding priority with an empty stack.
  - **Rituals** (§8): a ritual no longer happens when its last card goes into the zone. It waits there until its player forms it with `ritualForm`, which checks its WP again.
  - **Unchanged:** everything else: the handshake, the encoding of an action, the log, the digest, the turn window, results and ranked play.
- **v6, Wed 23 Dec 2026** (the owner: "also make sure you allow priority check precombat on opponents turn willow did not allow that"): the other player may answer before the attackers. `PROTOCOL_VERSION` is 6, because a log with the new window does not replay on a version-5 client, and version 5 was released (1.4.0, 21 Dec 2026): a version-5 page asks for a reload once `config/version/engine` is 6, and the rules accept only `v === 6`.
  - **Combat** (§8, §6.8): in the step `pre` the turn player's pass, or `advancePhase`, hands priority to the other player; once both have passed on the empty stack, the attackers step begins. Its wait is `respond`, whose default is that second pass.
  - **Unchanged:** everything else: the moves and their encoding, the log, the digest, the turn window, results and ranked play.
- **v7, Thu 24 Dec 2026** (the owner: "i would double check the stack logic and make sure that the stack always resolves before the stack rituals"; "its rules as written, comes after the stack"): the Double Cancel Spike happens after the stack. `PROTOCOL_VERSION` is 7, because a log with a Double Cancel Spike replays differently on a version-6 client, and version 6 was released (1.4.1, 24 Dec 2026): a version-6 page asks for a reload once `config/version/engine` is 7, and the rules accept only `v === 7`.
  - **The stack** (§8): both Cancels' WP comes back after every card has resolved, not when the Spike is put on the stack; the Spike's 2 more are dealt then too, at its target if still there, and judged. A move's ritual messages are all shown, in order (`pendingRitualPopup` may hold several).
  - **Unchanged:** everything else: the moves and their encoding, the log, the digest, the turn window, results and ranked play.
  - **Willow's lineage** (Thu 24 Dec 2026, N20.9; §2, §3, §4.19, §9, §10): `lineage/{uid}`, a new top-level name, where a player's device keeps what Willow has learned from that player. Matches stay as they are, so the protocol version stays.
  - **Placement games against Willow** (Thu 24 Dec 2026, N20.10; §4.12, §4.15, §4.17, §6.12, §9, §10): `rk/wt/{uid}`, the ticket made in the update that ends a ranked search nobody has paired, and a third way to write `ratings/{uid}`: one game more and the day's count, nothing else, the row naming no match. A ranked join deletes a ticket left open (`rankedJoinUpdate`); the cup needs the row to name a match. `first` and `settled` count `w + l`, the games against real opponents. The offer, the start, the local game and the count back in the lobby are §6.12's; the device keeps the game in `DEVICE_PLACEMENT_KEY`. Matches stay as they are, so the protocol version stays.
- **v8, Sat 26 Dec 2026** (the owner: "when using last breathe ritual you should go to one and stop all damage taht turn so you cannot lose the game (negates damage on the stack, but only when used)"; "if at end of the current turn you have no landscapes in play--you lose the game", for either player, at the end of every turn, once they have had one): `PROTOCOL_VERSION` is 8, because a log with a Last Breath, or in which a turn ends while its other player has no landscape, replays differently on a version-7 client, and version 7 was released (1.4.2, 24 Dec 2026): a version-7 page asks for a reload once `config/version/engine` is 8, and the rules accept only `v === 8`.
  - **Last Breath** (§8) sets `GameState.mistTurn`: nothing deals damage until the turn ends.
  - **No landscape in play** (§8, `noLandscapes`) is looked at for both players at the end of every turn. With none on either side the turn player wins.
  - **A block** of a being that has left play can't be taken back with `withdrawBlockers`.
  - **Priority as in Magic** (Sun 27 Dec 2026, before the release of version 8; the owner: "make the priority exactly like magic in phases and steps", "before damage the both users should get to have priority to cast something (example: ignite) before combat damage is set and turn passes"): §6.8, §7, §8.
    - Both players get priority in every step but `replenish` and the choices of the attackers and of the blockers, in which nobody casts anything. Two passes in a row end a step. The new combat steps `attacked` and `after` follow the attackers and the damage; a turn begins in `draw`, no longer in `play1`, online too.
    - Two passes over the stack resolve its top card alone, and both may act again before the next one. Whoever casts a card keeps priority. Anything a player does but a pass begins a new round of passes.
    - The attacker says how the unblocked damage counts right after the blocks, before the last answers (`GameState.damageMode`), no longer as it is dealt.
    - `endTurn` still goes to the end step, and the other player may act there before the turn ends.
    - The waits of §6.8 keep their names. `respond` is now anybody's wait on an empty stack outside a decision of theirs, the turn player's included, and `early` is `replenish` alone.
    - Beings and landscapes need an empty stack. A being in the ritual zone counts for the question whether anybody can block. `GameState.passedBy` names the player whose pass still counts; the stack's own record of passes (`stackPassPriority`) is gone.
  - **Rituals and Cancel** (Sun 27 Dec 2026; the owner: "make sure that rituals triggering and the stack resolving is organized"): §8. A card taken by a Cancel from outside a stack ritual breaks it; `stackHistoryPlays` holds `StackPlay`s, each with its entry's id, its target, the Cancel that took it, and why it missed what it was aimed at (`did`). A Grow's new Ancient is chosen once the stack is empty. STACK WAR goes to whoever plays the last card.
  - **Unchanged:** everything else: the moves and their encoding, the log, the digest, the turn window, results and ranked play.
- **v9, Sun 27 Dec 2026** (the owner, on one clock for each player's whole game: "i choose 1, but follow the strict rules of mtga timing"): time as in MTG Arena. `PROTOCOL_VERSION` is 9, because the head has other fields, the clocks' limits are part of every digest, and a timeout does something else in a log than on a version-8 client, and version 8 was released (1.5.0, 27 Dec 2026): a version-8 page asks for a reload once `config/version/engine` is 9, and the rules accept only `v === 9`.
  - **The clocks** (§6.8, §7): a game clock of 15 minutes for each player, and a turn clock of 61 s in one's own turn and 45 s in the other player's, with the time that moves and steps add, the rope, and extra time for quick turns. `game/clock.ts` keeps them in `GameState.clocks`; `cfg` is `{pregameMs, clock}`, and the deadline has `since` and `from`, no longer `windowAt` and `acted`.
  - **Losing on time** (§4.9, §6.7, §6.8): `time`, a new word in `END_REASONS`, `CLAIM_WHYS` and `HISTORY_WHYS`, when the game clock runs out, also in a final-blow window. `afk` stays: it now needs 150 s of being asked without an answer, where it took three missed deadlines in a row.
  - **The head** (§4.7) has `pw`, `ta` and `tb` beside `ws`, so the rules know both game clocks to the millisecond. `ws` begins with the later Ancient pick, which a start marker written alone names as `since`.
  - **The waiting player's claim** (§4.7, §4.8, §6.6): the rules take it `turnGraceMs` after the last move, or after the end of the game clock, and the replay holds it to the deadline of the clocks. Its entry has that time in `due`, before which the rules refuse it, so a page whose clock is ahead of the server's claims no sooner than the replay allows. A player's own claim has it too, so such a page ends nobody's time early.
  - **Playing on** (§4.7, §6.6): once a player's game clock has been over for `turnGraceMs`, the rules take no move of theirs but `claimTimeout` and `concede`, and the replay finds one.
  - **The stored head** (§6.6) is compared as a whole. Until now only `toAct` was, which is right again after one that was false has moved a player's time onto the other one's clock.
  - **Matches of another version** (§4.9, §6.10) end with the void `version`, a new word in `VOID_WHYS`, written by the first of their two players who comes back. The rules take no move and no claim in them any more (§4.7, §4.9). So a release with a new version ends the matches that are running then: whoever makes it lets them end first (OPERATIONS.md, "A release with a new protocol version").
  - **A dispute names its version** (§4.9, §6.6): `v`, which the rules hold against `meta/v`. An app of 1.5.0 that a player still has open somewhere can't end their games of version 9 any more.
  - **A dispute is never left out** (§6.6): it waits for a result of the page's own that is unanswered, where it was dropped for good. And while a match has a claim, only its owner can take away the lock that brings a player back to it (§4.3).
  - **Bad lines** (§6.5, §6.6, §6.8): the log is read from the server and never from what the SDK shows, which could be a claim of this page's that is about to be refused, and then looked like a win; a move or a pick whose answer was lost with the connection counts; and a claim that the page could not take just then is sent again.
  - **Auto-pass** (§6.8) is held only for a player who may have left, no longer for one whose time ran out while they were playing.
  - **Gone:** the 30 s for each decision, the turn window of version 2 and three timeouts as a loss, with the limits `turnShownMs`, `turnMs`, `afkLimit`, `windowMs` and `windowShownMs`. A game against Willow still has 30 s for each decision, and its pause.
  - **Unchanged:** everything else: the moves and their encoding, the log, the default of each timeout, abandon, results and ranked play.
- **v10, Tue 29 Dec 2026** (the owner: "BUG: grow didnt resolve when on top of the stack until the entire stack resolved"): a Grow does all it says as it resolves (§8). `PROTOCOL_VERSION` is 10, because a log with a Grow in it replays differently than on a version-9 client, and version 9 was released (1.5.5, 28 Dec 2026): a version-9 page asks for a reload once `config/version/engine` is 10, and the rules accept only `v === 10`.
  - **The choice of a new Ancient is owed at once** (§6.8, §7, §8): the wait `newAncient`, beside `discard` and `recycle`. The game stands still for it, in either player's turn, with cards on the stack and without, after an exiled Cancel too. Before this the choice came when the stack was empty, and in the other player's turn it was refused until the game waited for its player again. A timeout keeps the Ancient that is there.
  - **Time for the choice** (§6.8): whoever is asked for a new Ancient has at least 15 s left for it on the turn clock.
  - **Ancient Stasis** holds back the choice of its two Grows, and of no other, and a card that breaks it lets the choice come. A Grow whose player has been asked (`StackPlay.asked`) is no card of it any more.
  - **Two Grows of one player** in one stack ask twice, once each.
  - **The game's log** names the new Ancient that was chosen, and says so when none comes yet because an Ancient Stasis lies in the stack.
  - **Unchanged:** everything else: the order of the stack, the other stack rituals and when they come, the moves and their encoding, the clocks and what else adds to them, results and ranked play.
- **v11, Fri 1 Jan 2027** (the owner: a player could win on turn one by destroying the other's only landscape): no Flame Wave before the player it would hit has played three landscapes from their hand (§8). `PROTOCOL_VERSION` is 11, because a log with an early Flame Wave in it replays differently than on a version-10 client, and version 10 was released (1.5.6, 29 Dec 2026): a version-10 page asks for a reload once `config/version/engine` is 11, and the rules accept only `v === 11`.
  - **The state** counts the landscapes each player has played from their hand (`landscapesPlayed`).
  - **Unchanged:** everything else.
- **The lobby's numbers** (Sun 27 Dec 2026; §3, §4, §4.1, §4.10, §4.17, §6.1, §10): everybody in the lobby sees how many players are online and how many mean to come to the cup. New are signing up for the Saturday Cup, `cup/{k}/in/{uid}`, `cup/{k}/n` and `rate/{uid}/cup`, and a row in `cup/{k}/s` asks for the player's sign-up in the same update. The lobby follows the players online on every tab and up to 101 of them. Nothing is played differently, so the protocol version stays; it comes with the release of version 9. A page from before it can't hand in a game of a player who has not signed up.
- **Challenges to friends** (N35; §3, §4, §4.2 to §4.4, §4.12, §4.14, §4.20, §6.13, §10): a player challenges a friend from the lobby, and the match starts when the friend says yes. New are `chal/{uid}`, a third way to a casual match in the rule of the meta, `flags/challenge` and three limits in `/config`, and the rate kind `chal`. A join deletes the player's own challenge, and the rules take none while one stays. The presence status `willow` now says that friends can challenge the player at Willow; who searches meanwhile stays `queue`. Nothing is played differently, so the protocol version stays: a page from before it never writes a challenge and never sees one, so a challenge to it runs out. Rules and `/config` go live before the client.
