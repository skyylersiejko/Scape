# Scape online play: the Phase 0 contract

Protocol version 1. Written Thu 3 Dec 2026 by the `contract` agent (Phase 0, Wave 1).

| | |
|---|---|
| Code | `bot-demo/src/net/contract.ts` (paths, keys, shapes, limits, update builders), `bot-demo/src/game/actions/parse.ts` (action validation and encoding) |
| Tests | `bot-demo/test/contract/` (the doc-sync test keeps the three machine-readable tables below equal to the code) |
| Rules evidence | The rules spike's verdict, `bot-demo/tools/rules/spike/VERDICT.md` on branch `p0/spike`: GO, every check passed on the RTDB emulator |
| Rules | `database.rules.json`, generated from `contract.ts` by `bot-demo/tools/rules/`, tested in `bot-demo/test/rules/`. Its README (`bot-demo/tools/rules/README.md`) explains each rule and lists where the rules are stricter than this document first said; §4 now states all of those. |
| Precedence | For Phase 0 this document wins over the research drafts (D2, D3). Change it together with the code, and bump `PROTOCOL_VERSION` for anything incompatible (§11). |

Phase 0 goal: two players open Scape, enter an online lobby, press **Play Online**, are paired, and play a complete match, with reloads, disconnects and timeouts handled. It runs on the free Spark plan: Realtime Database (RTDB) and Anonymous Auth, no Cloud Functions. Clients are trusted to run the same engine; the security rules enforce everything they can. **Play vs Willow** is local and does not touch anything in this document.

## 1. Scope and principles

- **Casual 1v1 only.** No ratings, Elo, chat, profiles, accounts, `/config` reads, rate limits or moderation in Phase 0 (all P1, §13). The rules hard-code the limits of §3.
- **Players are anonymous guests** named `Guest-NNNN` (Anonymous Auth).
- **A match is an action log, not a stored state.** The database holds the match meta, the commits and reveals that make the seed, two Ancient picks, a write-once action log, a `head` pointer, match presence and the result. Every client replays genesis plus the log with the same deterministic engine.
- **One class of writer per node.** Everything not listed here is denied. Deletes are denied unless listed: `.validate` does not run on a deleted node, so any node whose existence matters forbids deletes in `.write`.
- **Server time.** Every `at` is written with `serverTimestamp()` and must equal `now`.
- **The rules enforce** identity, consent, order, turn ownership and timing. **Peers enforce** game legality by replaying each other's moves (§6.6).
- **No legacy names.** None of the top-level names (`presence`, `mm`, `active`, `matches`) is a legacy Scape name (`users`, `challenges`, `gameRooms`, `chats`, `friendRequests`, `tournaments`, `globalChat`, `announcements`, `matchmakingQueue`).

### Rules-language facts this contract relies on (all verified by the spike)

1. **One update, one merged tree.** In a multi-path `update()`, every path's rule (`.write` and `.validate`) sees the merged post-write tree through `newData` walked up to the root (called **NR** below): other paths' new values, their deletes and their resolved `serverTimestamp()` values. `root` is the pre-write tree. One failing path rejects the whole update and nothing is written. Two clients racing for one write-once slot: exactly one wins.
2. **Server time.** A `serverTimestamp()` value satisfies `newData.val() === now`. Every placeholder in one update resolves to the same `now`, so `actions/{key}/at === head/at` holds for a move.
3. **onDisconnect.** An `onDisconnect` write resolves `serverTimestamp()` when it fires, so `at === now` holds then. Its rules are checked when it is set **and again when it fires**; if they fail at fire time the server **drops the write silently**. A silent network drop (no socket close) is noticed by the server only after a delay, so the abandon window (`abandonMs`, 90 s) starts late and must also cover that delay.
4. **Null is an error.** `=== null` and `!== 'x'` evaluate normally, but `<`, `<=`, `-`, `+ 1` and `+ ''` on a missing value are errors, and an error in any evaluated branch denies the whole rule, `||` included. Every rule below that reads possibly-missing data **guards it with `exists()` (or a type check) first, inside its own branch**; such branches go after granting branches that cannot error. Missing data therefore fails closed.
5. **Keys.** Integer keys pass the rules but come back from `val()`, REST and range reads as arrays with holes. The action log therefore uses `s` + 6 zero-padded digits (`actionKey(n)`, e.g. `s000007`); the rule builds the same key with a ternary (`KEY(n)`, §4.8). These keys never coerce to arrays and sort in seq order.
6. **Regexes.** `.matches()` works on values and `$` variables, including `{n,m}` quantifiers, `\d` and the `/i` flag.
7. **Query rules.** `query.orderByChild`, `query.equalTo` and `query.limitToFirst` rules work with the v13 SDK for `get()` and live listeners (and for REST). A missing `limitToFirst` is denied.
8. **Auth tokens.** Guests have `auth.token.firebase.sign_in_provider === 'anonymous'` and **no** `email_verified` claim; write `auth.token.email_verified === true`, never `!== false`. Upgrading with `linkWithCredential` keeps the uid and the provider becomes `'password'` at once.
9. **Parents validate.** An ancestor that still exists after a write is validated, so deleting one field of a node whose `.validate` needs it is denied.

The spike ran on the emulator only; production behaviour is an open risk (§12).

## 2. Identifiers and formats

| What | Format | Where it is checked |
|---|---|---|
| uid | Firebase Auth uid: 1–128 ASCII letters or digits (`UID_RE`). Test uids such as `p1` fit. | path builders; targets in `parseAction` |
| mid (match id) | An RTDB push id, `push(ref(db, 'matches')).key`: exactly 20 characters of `[-0-9A-Za-z_]` (`MATCH_ID_RE`). | path builders; rules on `matches/$mid` |
| seq | Integer. `0` is the start marker; moves are `1 … maxSeq` (at most `ACTION_KEY_MAX_SEQ`, 999999). | rules on `head` and `actions` |
| Action key | `actionKey(n)` = `s` + the seq as 6 zero-padded digits (`ACTION_KEY_RE`); `parseActionKey(key)` reads it back. Build every log key with these. | path builders; rules on `actions/$key` |
| Card instance id | `c<n>`, 1–6 digits (`CARD_ID_RE`), made by the deterministic engine. Legacy ids from today's `makeId` are also accepted in actions: `ci_<uuid>` and, where `crypto.randomUUID` is missing (plain-http LAN pages), `ci_<ms>_<base36>` (`LEGACY_CARD_ID_RE`). Online games only produce `c<n>`. | `parseAction` |
| Target | `'opponent'`, a uid, or a card id. The local game's own uids (`bot_opponent`, `guest_<ms>`) are not valid targets: use `'opponent'`. | `parseAction` |
| Ancient id | One of `ANCIENT_IDS` (the vocabulary table). | `parseAction`; rules on `setup/anc` |
| Digest | 1–16 characters of `[0-9a-z]` (`DIGEST_RE`); 64-bit FNV-1a as 16 hex characters fits. | rules on `head/h` and `actions/{key}/h` |
| Secret, commit hash | 32 bytes as 64 lowercase hex characters (`HEX64_RE`). The game seed derived from them (§6.4) is 16 bytes and is never stored. | rules on `setup/c` and `setup/r` |
| Display name | `Guest-` and 1–6 digits (`GUEST_NAME_RE`). | rules on `presence/{uid}/n` |
| Timestamps | Milliseconds since the epoch, server time. | rules (`=== now`) |

## 3. Constants

These are built into the client and the rules; the security rules are generated from them. They are never `/config` values: the timers are part of every game's digest and of the rules, so a live edit would desync running matches. The values the owner can change live (caps, SP, the Elo table, chat limits, switches) are in `/config` (§4.14).

Tests use the **test values** (`TEST_LIMITS`): the emulator's `now` is real time, so rules and E2E tests really wait. Generate the test rules from `TEST_LIMITS` and inject the same object into the client. The two-browser suites use `E2E_LIMITS` (`src/net/limits.ts`), which is `TEST_LIMITS` with more room where two real browsers race a deadline.

<!-- contract-constants:begin -->
| Name | Value | Test value | Unit | Enforced by | Meaning |
|---|---|---|---|---|---|
| `PROTOCOL_VERSION` | 2 | 2 | version | rules, clients | Carried as `v` by queue entries and match meta; the rules accept only this value. A client older than `config/version/engine` asks for a reload. |
| `turnShownMs` | 30000 | 2000 | ms | clients, engine | Turn and priority deadline shown to players, counted from `head.at`. The pending player's own client applies its default here. Every engine timer used in play is at most this. |
| `turnGraceMs` | 15000 | 1000 | ms | clients | Network grace after a shown deadline (the turn's and the window's). |
| `turnMs` | 45000 | 3000 | ms | rules | `turnShownMs + turnGraceMs`: from `head.at`, the waiting player may write `claimTimeout`. |
| `earlyMs` | 10000 | 1000 | ms | engine | Deadline of the replenish and draw steps (pending kind `early`). The turn player's client advances after 1 s by sending `claimTimeout`. |
| `afkLimit` | 3 | 3 | timeouts | engine | Consecutive timeouts that lose the match (`afk`). |
| `abandonMs` | 90000 | 3000 | ms | rules | Opponent's match presence off this long: the present player may claim `abandon`. Starts when the server notices the disconnect. |
| `noShowMs` | 60000 | 2000 | ms | rules | From `meta.at`: a committed player whose opponent never committed may void (`noshow`). |
| `revealMs` | 30000 | 2000 | ms | rules | From the later commit: a revealed player whose opponent has not revealed wins (`noreveal`). |
| `ancientMs` | 60000 | 2000 | ms | rules | From the later reveal: the Ancient pick window. After it a player who picked may void a casual match, or wins a ranked one (`noancient`). |
| `confirmMs` | 60000 | 2000 | ms | nothing | Unused since version 2; `disputeWindowMs` replaced it. Kept because names are never removed. |
| `disputeWindowMs` | 180000 | 2000 | ms | rules, clients | From `claim.at`: a claim nobody disputed is final, whatever presence says (§4.9). |
| `queueStaleMs` | 120000 | 3000 | ms | rules | A queue entry this old whose owner's presence is off may be deleted by anyone. |
| `queueMaxAgeMs` | 600000 | 10000 | ms | rules, clients | A queue entry this old may be deleted by anyone, whatever its owner's presence says; clients no longer pair with it. |
| `staleMatchMs` | 86400000 | 10000 | ms | rules | A match this old with no claim may be voided (`stale`). |
| `maxSeq` | 3000 | 60 | actions | rules | Highest action seq; a match whose head reached it may be voided (`maxseq`). |
| `actionMaxLen` | 512 | 512 | characters | rules, `parseAction` | Longest canonical action JSON (`actions/{key}/a`). |
| `maxActsPerPlayer` | 1499 | 29 | actions | rules | Actions one player may write in a match (`head.na`, `head.nb`). Past it only `BUDGET_FREE_ACTIONS` are accepted from that player (§4.7). |
| `windowMs` | 180000 | 9000 | ms | rules | The turn window: from `head.ws`, the waiting player may write `claimTimeout` without waiting for `turnMs` (§4.7). |
| `windowShownMs` | 165000 | 8000 | ms | clients, engine | The same window as the engine and the players see it: `windowMs - turnGraceMs`. |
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
| `LB_QUERY_MAX` | 100 | 100 | rows | rules, clients | Largest `limitToLast(n)` of the leaderboard query on `lb/{season}` (§4.12). |
| `HISTORY_QUERY_MAX` | 50 | 50 | rows | rules, clients | Largest `limitToLast(n)` on `history/{uid}` (§4.12). |
| `DISPUTES_QUERY_MAX` | 100 | 100 | records | rules, clients | Largest `limitToLast(n)` on `mod/disputes` (§4.13). |
| `DEBUG_LOGS_KEPT` | 5 | 5 | logs | clients | Debug logs a client keeps on the device (§9). |
<!-- contract-constants:end -->

Invariants (tested for the production, test and two-browser values): `turnMs = turnShownMs + turnGraceMs`; `windowShownMs = windowMs - turnGraceMs`; `windowMs >= 3 × turnMs`; `maxActsPerPlayer = maxSeq / 2 - 1`; `maxSeq <= ACTION_KEY_MAX_SEQ`; every timer that `onlineGameConfig()` uses in play (priority, blocks, early) is at most `turnShownMs`, so the engine never rejects a timeout claim that the rules allow. In production also `maxActsPerPlayer × turnMs < staleMatchMs` (67,455 s < 86,400 s: spending the whole budget at the last moment of every turn still ends before the match is stale) and `disputeWindowMs > abandonMs`. With the production values, `onlineGameConfig()` equals `defaultGameConfig(true)` of `game/pending.ts` (priority and blocks 30000, early 10000, pregame 60000, abandonMs 90000, afkLimit 3, strictWasp true).

<!-- contract-vocab:begin -->
| Vocabulary | Values |
|---|---|
| `ACTION_TYPES` | `selectAncient`, `reselectAncient`, `advancePhase`, `endTurn`, `passPriority`, `playCard`, `declareAttackers`, `declareBlockers`, `finishBlocks`, `chooseDamageMode`, `useAncient`, `sacrificeAncient`, `sacrificeLandscape`, `ritualAdd`, `ritualRemove`, `resolveRitualTarget`, `cancelRitualTarget`, `cultivate`, `study`, `evolve`, `nourish`, `lastBreath`, `sacAncientAndLandscapes`, `discard`, `concede`, `claimTimeout`, `claimAbandon` |
| `BUDGET_FREE_ACTIONS` | `concede`, `claimTimeout`, `claimAbandon` |
| `ANCIENT_IDS` | `nest_of_swarm`, `misty_isle`, `smoldering_volcano`, `cavern_of_the_see`, `field_of_imagination` |
| `MATCH_MODES` | `casual`, `ranked` |
| `PRESENCE_STATUSES` | `lobby`, `queue`, `match`, `willow` |
| `CLAIM_WHYS` | `game`, `concede`, `afk`, `abandon`, `noreveal`, `noancient` |
| `FORFEIT_WHYS` | `abandon`, `noreveal`, `noancient` |
| `FINAL_AT_ONCE_WHYS` | `abandon`, `noreveal`, `noancient`, `concede` |
| `HISTORY_WHYS` | `game`, `concede`, `afk`, `abandon`, `noreveal`, `noancient`, `ruled` |
| `VOID_WHYS` | `noshow`, `noancient`, `stale`, `maxseq` |
| `DISPUTE_WHYS` | `parse`, `illegal`, `digest`, `toAct`, `claim`, `reveal`, `start` |
| `DISPUTE_REVIEWS` | `upheld`, `rejected`, `engine`, `unclear` |
| `END_REASONS` | `life`, `landscapes`, `imagination`, `finalBlow`, `concede`, `afk`, `abandon`, `noancient`, `win` |
| `CONFIG_FLAGS` | `ranked`, `chat`, `dm`, `chatRead` |
| `CHAT_READ_MODES` | `all`, `accounts`, `none` |
| `RESERVED_USERNAMES` | `admin`, `administrator`, `mod`, `moderator`, `staff`, `system`, `support`, `help`, `official`, `owner`, `root`, `server`, `scape`, `scapebot`, `willow`, `player`, `null`, `undefined`, `everyone`, `here`, `dev` |
| `TOP_LEVEL_NAMES` | `presence`, `mm`, `matches`, `active`, `usernames`, `profiles`, `em`, `ratings`, `history`, `lb`, `wallet`, `rk`, `rate`, `chat`, `mchat`, `dm`, `friends`, `freq`, `blocks`, `prefs`, `mod`, `admins`, `mods`, `config` |
<!-- contract-vocab:end -->

The vocabularies of chat, friends and moderation (`RATE_KINDS`, `EMOTES`, `REPORT_KINDS`, `MOD_ACTS`, …) are in `docs/multiplayer/SOCIAL.md`.

## 4. Data layout and who writes what

All paths are from the database root. **NR** means the database as it will be after the whole update; **root** means before it (fact 1). "Participant" means `auth.uid` is `meta.a` or `meta.b` of the match; **other** is the participant who is not `auth.uid`. Every write needs `auth != null`. Reads of possibly-missing data are guarded with `exists()` or a type check first (fact 4); the notes below name the places where data may legitimately be missing.

<!-- contract-paths:begin -->
| Path | Builder | Value | Writers (summary) |
|---|---|---|---|
| `presence/{uid}` | `presencePath(uid)` | `{on, at, n, st?}` | the owner, plus its onDisconnect |
| `mm/q/{uid}` | `queueEntryPath(uid)` | `{at, v, claim?}` | the owner; anyone may delete a stale entry |
| `mm/q/{uid}/claim` | `queueClaimPath(uid)` | `{by, m}` | the pairing player, once, in the pairing update |
| `mm/r/{uid}` | `rankedQueueEntryPath(uid)` | `{at, v, r, claim?}` | the owner; anyone may delete a stale entry (§4.12) |
| `mm/r/{uid}/claim` | `rankedQueueClaimPath(uid)` | `{by, m}` | the pairing player, once, in the ranked pairing update |
| `active/{uid}` | `activePath(uid)` | mid | the pairing update; cleared by either player after a result |
| `matches/{mid}` | `matchPath(mid)` | the match | (read root for participants and admins) |
| `matches/{mid}/meta` | `metaPath(mid)` | `{a, b, mode, v, at}`; ranked: also `{ra, rb, ga, gb, qa, qb, sa, sb, pl}` | `a`, once, in the pairing update |
| `matches/{mid}/setup` | `setupPath(mid)` | `{c, r, anc}` | (container) |
| `matches/{mid}/setup/c/{uid}` | `commitPath(mid, uid)` | `{h, at}` | the owner, once |
| `matches/{mid}/setup/r/{uid}` | `revealPath(mid, uid)` | `{s, at}` | the owner, once, after both commits |
| `matches/{mid}/setup/anc/{uid}` | `pickPath(mid, uid)` | `{d, at}` | the owner, once, after both reveals |
| `matches/{mid}/head` | `headPath(mid)` | `{seq, by, at, toAct, h, na, nb, ws}` | the start marker, then every move (§4.7) |
| `matches/{mid}/actions` | `actionsPath(mid)` | the log | (container) |
| `matches/{mid}/actions/{key}` | `actionPath(mid, n)` | `{n, by, t, a, at, h}` | the mover, once, with head seq n; `key = actionKey(n)` |
| `matches/{mid}/presence/{uid}` | `matchPresencePath(mid, uid)` | `{on, at}` | the owner, plus its onDisconnect |
| `matches/{mid}/result` | `resultPath(mid)` | `{claim, ok, dispute, void, applied, ruling}` | (container) |
| `matches/{mid}/result/claim` | `claimPath(mid)` | `{w, why, by, at, seq?, h?}` | a participant, once (§4.9) |
| `matches/{mid}/result/ok/{uid}` | `okPath(mid, uid)` | number | the claimer's opponent, once |
| `matches/{mid}/result/dispute/{uid}` | `disputePath(mid, uid)` | `{seq, why, at}` | the owner, once, before the claim is final |
| `matches/{mid}/result/void` | `voidPath(mid)` | `{why, by, at}` | a participant, once |
| `matches/{mid}/result/applied` | `appliedPath(mid)` | `{w, da, db, by, at}` | ranked: a participant or an admin, once, in the apply (§6.12) |
| `matches/{mid}/result/ruling` | `rulingPath(mid)` | `{w, by, at, note?, log}` | ranked: an admin, once, after a no contest |
| `usernames/{key}` | `usernamePath(key)` | uid, or `-` for a reserved name | an account, once, with its profile; `key = usernameKey(name)` |
| `profiles/{uid}` | `profilePath(uid)` | `{n, k, at, c?}` | the account, once, with its username; later only `c` |
| `em/{ekey}` | `inboxPath(ekey)` | uid | a verified account, once; `ekey = emailKey(its email)` |
| `ratings/{uid}` | `ratingPath(uid)` | `{r, g, w, l, st, bs, best, dd, dn, at, m?}` | the owner, once, with the first values; then only the apply |
| `history/{uid}` | `historyPath(uid)` | the player's ranked games | (container) |
| `history/{uid}/{mid}` | `historyRowPath(uid, mid)` | `{o, n, w, d, r, why, at}` | the apply, once |
| `lb/{season}` | `leaderboardPath(season)` | the season's board | (container) |
| `lb/{season}/{uid}` | `leaderboardRowPath(season, uid)` | `{r, n}` | anyone, but only the exact truth; in practice the apply |
| `wallet/{uid}` | `walletPath(uid)` | `{sp, fw, m}` | the apply |
| `rk/pend/{uid}` | `rkPendPath(uid)` | mid | the ranked pairing update; deleted once that match is settled |
| `rk/pp/{x}/{y}` | `rkPpPath(x, y)` | `{d, n, m}` | the ranked pairing update, both directions |
| `rk/pair/{x}/{y}` | `rkPairPath(x, y)` | `{d, n, m}` | the apply, both directions |
| `rk/dz/{uid}` | `rkDzPath(uid)` | `{n, m, log?}` | a match's first ranked dispute, for both players; admins |
| `rk/pz/{x}/{y}` | `rkPzPath(x, y)` | mid | a match's first ranked dispute, both directions; deleted with the ruling |
| `mod/disputes/{mid}_{uid}` | `disputeRecordPath(mid, uid)` | `{m, u, k, why, seq, at}` | the disputer, once (§4.13) |
| `mod/disputes/{mid}_{uid}/x` | `disputeDiagnosticsPath(mid, uid)` | `{v, hp?, hx?, d?, ua?, cv?}` | the disputer, once, after the record |
| `mod/disputes/{mid}_{uid}/rv` | `disputeReviewPath(mid, uid)` | `{by, r, at, note?, log}` | an admin, once |
| `config` | `configPath()` | §4.14 | the owner, from the console or a tool |
| `config/flags/{flag}` | `configFlagPath(flag)` | boolean; for `chatRead` one of `CHAT_READ_MODES` | admins |
<!-- contract-paths:end -->

The path builders throw on a malformed uid, mid or seq, so bad data can never address another node. The update builders `pairUpdate`, `pickUpdate`, `startUpdate` and `moveUpdate` return the exact multi-path maps described below. Value shapes are the TypeScript interfaces in `contract.ts` (`PresenceValue`, `QueueEntry`, `MatchMeta`, `MatchHead`, `ActionEntry`, …); `Stamped<T>` is the write-side shape with `at: serverTimestamp()`.

### 4.1 `presence/{uid}`: lobby presence

`{on: boolean, at: number, n: string, st?: 'lobby' | 'queue' | 'match' | 'willow'}`

- **Write:** `auth.uid === $uid`; never deleted (`newData.exists()`); `on` is a boolean; `at === now`; `n` matches `/^Guest-[0-9]{1,6}$/`; `st` is absent or one of the four statuses; no other children. The rule reads nothing that changes during a session, so the onDisconnect write still passes when it fires (fact 3).
- **Row shapes:** a row has `on`, `at` and `n` (and maybe `st`), or it is an offline **fragment** with no `n` and no `st` whose `on` is not `true`, such as `{on: false, at}`. The emulator checks an armed `onDisconnect().update()` child by child when it is armed (first `{on: false}`, then `{at}`, each merged with the stored row), and the client arms it before its first `set()`, so the rule must accept the fragment; for the same reason no presence rule compares two children of the row. A fragment is never online, so it never shows in the lobby query and never satisfies pairing's `presence/{b}/on === true` (§4.4).
- **Client:** whenever `.info/connected` turns true, first `onDisconnect(presence/{me}).update({on: false, at: serverTimestamp()})`, then `set(presence/{me}, {on: true, at: serverTimestamp(), n, st})`. `update` keeps `n` and `st`, so the fired write still validates. A status change is `update(presence/{me}, {st, at: serverTimestamp()})`; `at` is the time of the last write.
- **Self-heal:** listen to your own `presence/{me}` and, while connected, write `on: true` again whenever it reads `on: false`. A late onDisconnect from an earlier, silently dropped connection can fire after you have reconnected (fact 3).
- **Read:** any signed-in user may read one `presence/{uid}`. The lobby list is the query `orderByChild('on').equalTo(true).limitToFirst(n)`, `n ≤ LOBBY_QUERY_MAX` (200), on `presence` (`.indexOn: ["on"]`). The opponent's display name comes from here.

### 4.2 `mm/q/{uid}`: the casual quick-match queue

`{at: number, v: number, claim?: {by: uid, m: mid}}`. No heartbeat (the critique's fix): onDisconnect removes the entry.

- **Join (create or replace own entry):** `auth.uid === $uid`; root `active/{uid}` does not exist; an existing entry has no `claim`; `at === now`; `v === PROTOCOL_VERSION`; no `claim` in the new value; no other children.
- **Leave:** the owner may always delete its own entry (also through `onDisconnect().remove()`).
- **Stale delete:** anyone signed in may delete an existing entry when its owner's presence is not on (`presence/{uid}` missing, or its `on` is not `true`) and `now - data.at >= queueStaleMs`.
- **Too-old delete:** anyone signed in may delete an existing entry once `now - data.at >= queueMaxAgeMs` (10 min), whatever its owner's presence says. A presence row is its owner's own write and needs no connection, so an entry whose owner only claims to be online must still expire; without this, about 100 such entries written once over REST would fill every client's queue query for good. An honest player who waits that long is deleted too and writes a new entry (§6.2), so it loses its place. No owner write can keep the place, since every one stamps `at === now`; a rule that let one keep it would let a script keep its entries alive the same way.
- **Claim slot `mm/q/{uid}/claim`:** written once (`!data.exists()`), only in the pairing update (§6.2): `newData.by === auth.uid`; `newData.m` is a string with the mid format (check this before building paths from it); root `mm/q/{uid}` exists with `v === PROTOCOL_VERSION` and still exists in NR; root `matches/{m}/meta` does not exist and NR `matches/{m}/meta/a === auth.uid`, with NR `meta/a` or `meta/b` equal to `$uid`; children are exactly `by` and `m`. A claim is never edited; it disappears with its entry.
- **Read:** signed-in users, only as `orderByChild('at').limitToFirst(n)`, `n ≤ QUEUE_QUERY_MAX` (100), on `mm/q` (`.indexOn: ["at"]`), with or without a `startAt` (§6.2 reads from the player's own position with `startAt(at, uid)`); the owner may also read `mm/q/{uid}`.

### 4.3 `active/{uid}`: one match per player

A mid string.

- **Set:** only in the pairing update: `!data.exists()`; `newData` is a string with the mid format, naming a match created in this update (root `matches/{m}/meta` absent, NR present) whose NR `a === auth.uid` and whose NR `a` or `b` is `$uid`.
- **Clear (delete only):** by `$uid` or by the other participant of the match `data.val()`, once NR `matches/{data}/result/claim`, `…/void` or `…/dispute` exists (so also in the same update that writes it), or when root `matches/{data}/meta` does not exist. Never edited.
- **Read:** the owner only.

### 4.4 `matches/{mid}/meta`

`{a: uid, b: uid, mode: 'casual', v: number, at: number}`. `a` created the match; the engine's `player1` is `a`, `player2` is `b`.

- **Create once, in the pairing update:** `!data.exists()`; `$mid` has the mid format; `a === auth.uid`; `b` is a string other than `a` (check before building paths from it); `mode === 'casual'`; `v === PROTOCOL_VERSION`; `at === now`. Consent, all on root unless NR is named: `mm/q/{a}` and `mm/q/{b}` exist, both without `claim` and with `v === PROTOCOL_VERSION`; `presence/{b}` exists with `on === true`; `active/{a}` and `active/{b}` do not exist; NR `mm/q/{a}/claim/m === $mid` and NR `mm/q/{b}/claim/m === $mid`; NR `active/{a} === $mid` and NR `active/{b} === $mid`. No other children.
- Never edited or deleted.

### 4.5 `matches/{mid}/setup`: the handshake

All three are written by the owner (`auth.uid === $uid`), who must be a participant, exactly once, while root `matches/{mid}/result` does not exist; `at === now`; no other children; never deleted.

- `c/{uid}` = `{h, at}`: `h` matches `/^[0-9a-f]{64}$/`.
- `r/{uid}` = `{s, at}`: allowed only once root `c/{a}` and `c/{b}` both exist; `s` matches `/^[0-9a-f]{64}$/`. The rules cannot hash; peers check `sha256(s) === h` (§6.4).
- `anc/{uid}` = `{d, at}`: allowed only once root `r/{a}` and `r/{b}` both exist; `d` is one of `ANCIENT_IDS` (an `===` chain or a whitelist regex).

### 4.6 `matches/{mid}/presence/{uid}`: match presence

`{on: boolean, at: number}`. Written by the owner, a participant; `on` boolean; `at === now`; never deleted; no other children. The rule reads only the match meta, which never changes, so the onDisconnect write passes when it fires.

- **Client:** on every connect, `onDisconnect(ref).set({on: false, at: serverTimestamp()})`, then `set(ref, {on: true, at: serverTimestamp()})`. Arm `set()`, not `update()`: an armed `update()` is checked child by child (§4.1), and `{on: false}` merged with the stored row does not pass this row's check (`on` and `at`, with `at === now`). Leaving the match screen while connected writes `{on: false, at}`, which starts the abandon clock. **Self-heal** as in §4.1, while on the match screen.
- `at` is the time of the last change: for a disconnect, the moment the server noticed it, which for a silent network drop comes after a delay (fact 3). `abandonMs` counts from there.

### 4.7 `matches/{mid}/head`

`{seq: number, by: uid, at: number, toAct: uid | '', h: string}`, exactly these children. `toAct` is the only player who may move next, or `''` once the game is over.

Every head write: participant; `by === auth.uid`; `at === now`; `seq` is a number; `h` matches `/^[0-9a-z]{1,16}$/`; `toAct` is `''`, `a` or `b`; root `matches/{mid}/result` does not exist (any claim, dispute or void freezes the log); never deleted. Then one of:

- **Start marker** (root head does not exist, so nothing of it is read): `seq === 0`; NR `setup/anc/{a}` and NR `setup/anc/{b}` exist (the writer may add its own pick in the same update); `toAct !== ''`.
- **Move** (root head exists), with `T` = NR `actions/{KEY(seq)}/t` (§4.8):
  - `seq === data.seq + 1` and `seq <= maxSeq`;
  - root `actions/{KEY(seq)}` does not exist and NR `actions/{KEY(seq)}` does, and `h === NR actions/{KEY(seq)}/h`;
  - `toAct === ''` exactly when NR `result/claim` exists with `seq` equal to this seq: a move that ends the game carries its claim;
  - a `concede` or `claimAbandon` move always ends the game: `toAct === ''`, with its claim in the same update;
  - and the writer is allowed:
    1. `data.toAct === auth.uid` (the pending player, any action except `claimAbandon`, which needs 4 from the pending player too); or
    2. `T === 'concede'` (either player, any time); or
    3. `T === 'claimTimeout'`, `data.toAct` is the other player, and `now - data.at >= turnMs`; or
    4. `T === 'claimAbandon'`, whoever writes it, and **ABANDON_OK**: root `matches/{mid}/presence/{other}` has `on === false` and a numeric `at` with `now - at >= abandonMs`. A missing presence row never qualifies (the rule guards it first), and a move needs a head, so there is no abandon claim before the start marker.

### 4.8 `matches/{mid}/actions/{key}`

`{n: number, by: uid, t: ActionType, a: string, at: number, h: string}`, exactly these children. The key is `actionKey(n)`.

- **Write once** (`!data.exists()`, never deleted), by a participant: `n` is a number and `$key === KEY(n)`, where `KEY(x)` = `'s' + (x < 10 ? '00000' : x < 100 ? '0000' : x < 1000 ? '000' : x < 10000 ? '00' : x < 100000 ? '0' : '') + x` (the spike's verified ternary; the generator emits it as a macro and the head rule uses it too); `n >= 1` and `n === NR head/seq`; `by === auth.uid`; `at === now` (so `at === NR head/at`); `t` is one of `ACTION_TYPES`; `a` is a string of 1–`actionMaxLen` characters; `h === NR head/h`.
- **`a` begins with `{"t":"<t>"`:** `a.beginsWith('{"t":"' + t + '"')`, which ties `t` to the payload (`encodeAction` writes `t` first). The computed argument works on the emulator. Peers check `t` against the decoded action too (§6.6).
- The head rule makes the action and the head inseparable: either one without the other is rejected. Before the start marker no head exists, so `n === NR head/seq` is simply false.
- The log reads as an object keyed `s000001 …`; `actionEntries()` turns it into sorted `[n, entry]` pairs. Catch-up ranges use `orderByKey().startAt(actionKey(n))`.

### 4.9 `matches/{mid}/result`

Nothing under `result` is ever edited or deleted. Every write is by a participant, once (`!data.exists()`).

**`claim`** = `{w, why, by, at, seq?, h?}`: `by === auth.uid`; `at === now`; `w` is `a` or `b`; no `void` and no `dispute`, on root or in the same update (NR); then one of:

- **Log-based** (`why` is `game`, `concede`, `afk` or `abandon`), written in the same update as the move that ended the game: `seq` is a number equal to NR `head/seq`; root `actions/{KEY(seq)}` absent and NR present; `h === NR head/h`; NR `head/toAct === ''`. With `T` = NR `actions/{KEY(seq)}/t`: `why === 'concede'` exactly when `T === 'concede'`, and then `w !== auth.uid`; `why === 'abandon'` exactly when `T === 'claimAbandon'`, and then `w === auth.uid` and ABANDON_OK (§4.7); `why === 'afk'` needs `T === 'claimTimeout'` and `w !==` root `head/toAct`: the idle player, who was pending before the move, is never named the winner.
- **`noreveal`** (setup forfeit, no `seq` or `h`): root head absent; `w === auth.uid`; root `setup/c/{a}` and `setup/c/{b}` exist (guard both before reading their `at`); root `setup/r/{auth.uid}` exists and `setup/r/{other}` does not; `now - max(c/{a}/at, c/{b}/at) >= revealMs` (the max is a ternary).

**`ok/{uid}`** = a number, `=== now`: `auth.uid === $uid`; root `claim` exists and `claim.by !== $uid`.

**`dispute/{uid}`** = `{seq, why, at}`: `auth.uid === $uid`; no `void`, on root or in the same update; the claim, if one exists, is not final (FINAL below); `seq` is an integer `0 … maxSeq`; `why` is one of `DISPUTE_WHYS` (length ≤ `DISPUTE_WHY_MAX_LEN`); `at === now`. A dispute ends the match as no contest. It is never rate-limited in Phase 0 (casual matches have nothing to gain).

**`void`** = `{why, by, at}`: `by === auth.uid`; `at === now`; no `claim` and no `dispute`, on root or in the same update; then one of:

- `noshow`: NR `setup/c/{auth.uid}` exists (the voider may commit in the same update), root `setup/c/{other}` does not, and `now - meta/at >= noShowMs`;
- `noancient`: root `setup/r/{a}` and `setup/r/{b}` exist (guard both before reading their `at`), NR `setup/anc/{auth.uid}` exists, root `setup/anc/{other}` does not, and `now - max(r/{a}/at, r/{b}/at) >= ancientMs`;
- `stale`: `now - meta/at >= staleMatchMs`;
- `maxseq`: root `head` exists and `head/seq >= maxSeq`.

In short, a claim or a void is written only while the result has no claim, void or dispute, counting the same update; a dispute only while it has no void, counting the same update, and no final claim.

**FINAL** (used by the dispute rule; clients use `matchOutcome()`, which mirrors it). With `C` = the claim and `O` = the other participant of `C.by`: a claim exists, no dispute exists, and one of:

1. `C.why` is `abandon` or `noreveal` (rule-checked forfeits);
2. `ok/{O}` exists;
3. `O`'s match presence exists with `on === false` and `now - at >= abandonMs`;
4. `O`'s match presence exists with `on === true`, `now - C.at >= confirmMs` and `now - presence.at >= confirmMs` (online for the whole window).

A missing presence node satisfies neither 3 nor 4 (guarded with `exists()`).

### 4.10 Reads

- `presence/{uid}`: any signed-in user. `presence` itself: only the online query of §4.1.
- `mm/q`: only the query of §4.2; `mm/q/{uid}`: the owner.
- `active/{uid}`: the owner.
- `matches/{mid}` and everything under it: the two participants.
- Everything else: denied.

## 5. Action vocabulary and encoding

The 27 actions are `GameAction` in `bot-demo/src/game/actions/types.ts`. `parseAction` accepts exactly these shapes: the listed keys and no others, the listed types, and the cross-field checks. A key whose value is `undefined` counts as absent (JSON drops it); `null` is never valid. Id lists hold 1 to `ACTION_MAX_IDS` distinct card ids.

| `t` | Fields | Family | Online notes |
|---|---|---|---|
| `selectAncient` | `defId`: Ancient id | ancients | Never in the online log: the setup picks are replayed as these (§7). |
| `reselectAncient` | `defId`: Ancient id | ancients | After Grow. |
| `advancePhase` | none | turn | |
| `endTurn` | none | turn | |
| `passPriority` | none | priority | |
| `playCard` | `cardId`; `target?`; `pay?`: `{k: 'discard', cardId}` or `{k: 'extraLandscape'}` | plays | `pay.cardId` must differ from `cardId`. Wasp's cost is strict online (§8). |
| `declareAttackers` | `cardIds`: id list; `on`: boolean | combat | |
| `declareBlockers` | `pairs`: 1–52 `[blocker, attacker]`, each blocker once, blocker ≠ attacker | combat | |
| `finishBlocks` | none | combat | The defender ends the blocks step. |
| `chooseDamageMode` | `mode`: `additive` or `multiplicative` | combat | |
| `useAncient` | `target?` | ancients | |
| `sacrificeAncient` | none | sacrifice | |
| `sacrificeLandscape` | `cardId` | sacrifice | |
| `ritualAdd` | `cardId` | rituals | |
| `ritualRemove` | `cardId` | rituals | |
| `resolveRitualTarget` | `target` | rituals | |
| `cancelRitualTarget` | none | rituals | |
| `cultivate` | `yardBeingId`; `sacrificeIds`: id list without `yardBeingId` | abilities | |
| `study` | `yardSpellId`; `sacrificeIds`: id list without `yardSpellId`; `target?` | abilities | |
| `evolve` | `wp`: integer 0–`EVOLVE_MAX_WP`; `landscapeId` | abilities | |
| `nourish` | `beingId`; `yardLandscapeId` (≠ `beingId`) | abilities | |
| `lastBreath` | none | abilities | |
| `sacAncientAndLandscapes` | `landscapeIds`: exactly 2 distinct ids | sacrifice | |
| `discard` | `cardId` | discard | |
| `concede` | none | concede | Either player, any time; ends the game. |
| `claimTimeout` | none | turn | The pending player (its own default at `turnShownMs`) or the waiting player after `turnMs` (§6.8). |
| `claimAbandon` | none | turn | The present player once the opponent's match presence has been off for `abandonMs` (§6.9). |

Duplicate ids in a list are rejected because no legal action has them and today's engine would count a duplicated sacrifice twice (`cultivate`, `study` and `sacAncientAndLandscapes` copy the card into the yard twice).

**Encoding** (`encodeAction`): canonical JSON with no whitespace; `t` first, then the other keys sorted by UTF-16 code units; nested objects sorted the same way; arrays in their given order; `undefined` dropped. Equal actions always give equal strings. Example: `{"t":"playCard","cardId":"c3","pay":{"cardId":"c9","k":"discard"},"target":"opponent"}`.

**Size:** the canonical JSON is at most `actionMaxLen` (512) characters; longer actions are rejected. With `c<n>` ids of up to four digits (a game creates a few hundred ids), 52 attackers take at most 463 characters and 26 blocker pairs take 501, far beyond any real board. With legacy uuid ids, a dozen ids already exceed the cap.

**Validation:** `parseAction(raw)` returns `{ok: true, action}` with a fresh normalised copy (keys in canonical order, so `JSON.stringify` of it equals `encodeAction` of it) or `{ok: false, reason}`. It never throws, also on hostile objects (getters, proxies, cycles). **Decoding:** `decodeAction(json)` reads `actions/{key}/a`: a string of at most `actionMaxLen` characters, valid JSON, a valid action, and canonical (`encodeAction(action) === json`); anything else is rejected, so every action has exactly one spelling on the wire. Game legality is the reducer's job, not the parser's.

## 6. Match lifecycle

`TS` = `serverTimestamp()`. `serverNow()` = `Date.now() + .info/serverTimeOffset`. `digest(S)` below always means the timeless digest `digest(S, {timeless: true})` (§7). Every multi-path map below is ONE `update(ref(db), map)`.

### 6.1 Lobby

1. Sign in anonymously; the guest name is `Guest-` plus 4 digits.
2. Connect to the database only when the player enters Online (Spark allows 100 connections; local Willow games use none).
3. Presence as in §4.1, `st: 'lobby'`. Show the online count and list from the presence query; render names with `textContent` only.

### 6.2 Queue and pairing

1. **Join:** `set(mm/q/{me}, {at: TS, v: PROTOCOL_VERSION})`, then `onDisconnect(mm/q/{me}).remove()`; presence `st: 'queue'`.
2. **Watch** `active/{me}` (and your own `claim`): a mid appearing there means you were paired. While a pairing update of yours is unanswered, the SDK shows its local copy at `active/{me}`, on the claim and at the meta, to listeners added later and to `get()` as well: trust none of them until every such update (a cancelled search's too) has settled. A claim on your entry while `active/{me}` names no match means its creator has cleared your lock already (a dispute allows that, §4.3), and nobody can pair a claimed entry: once no update of yours is in flight, delete the entry (the owner may) and write a new one. A claim and its lock can reach you as two messages, so wait a moment before acting on a claim that has just appeared (the client waits 1 s).
3. **Find a partner** with the queue query: candidates are other entries without `claim`, with `v === PROTOCOL_VERSION`, younger than `queueMaxAgeMs`, whose owner's presence is on. Convention (not a rule): the entry with the smaller `at` (ties: the smaller uid) initiates; a newer entry initiates too once it has waited 5 s unclaimed. Correctness comes from the atomic update, not the convention. If your entry exists but the query is full without it (`QUEUE_QUERY_MAX` older entries), also read `orderByChild('at').startAt(yourAt, me).limitToFirst(n)` and pair on that window, where you are the oldest: otherwise older entries could hide every newer player. Delete the entries the rules let anyone delete (§4.2) as you see them, a few per look: too-old ones always, stale ones while the online list is complete (not capped). Your own entry stops being a candidate at `queueMaxAgeMs` too; another client deletes it, and you write a new one with a new `at`.
4. **Pair:** `mid = push(ref(db, 'matches')).key`, then `update(ref(db), pairUpdate(mid, me, them, TS))`. It writes `matches/{mid}/meta`, both `claim` slots and both `active` locks, all or nothing. A permission error means someone else won the race: re-evaluate, and look at your own entry again first (it may have been claimed or deleted meanwhile; write it again if it is gone).
5. **Both players then** delete their own queue entry (and cancel its onDisconnect) and join the match (§6.3).

A queued player may be paired at any moment, also while playing "Willow while you wait" (presence `st: 'willow'`). Its client must then join within `noShowMs`, or the match is voided as `noshow`.

### 6.3 Join

Match presence as in §4.6, and presence `st: 'match'`. Read `matches/{mid}` (participants may read the whole match).

### 6.4 Handshake: commit, reveal, seed, picks, start

1. **Commit.** `secret` = 32 bytes from `crypto.getRandomValues` (it works on plain-http pages too). `s` = its 64 lowercase hex characters. Store `localStorage[SECRET_STORAGE_PREFIX + mid] = s` **before** writing, so a reload can still reveal. `h` = lowercase hex of `SHA-256(secret)` (the 32 bytes, not the hex text). `set(commitPath(mid, me), {h, at: TS})`.
2. **Reveal.** Once both commits exist: `set(revealPath(mid, me), {s, at: TS})`.
3. **Verify.** When the opponent's reveal arrives: `hex(SHA-256(bytes(s_o))) === c[o].h`, else dispute `{seq: 0, why: 'reveal'}`.
4. **Seed.** `seed` = the first 16 bytes of `SHA-256(bytes(s_a) ‖ bytes(s_b) ‖ UTF-8(mid))`, where `a` and `b` are `meta.a` and `meta.b`. It is passed to the engine as `opts.seed` (a 16-byte `Uint8Array` or its 32 lowercase hex characters; `rng.ts` `seedFrom128`).
5. **Pick.** Within `ancientMs` of the later reveal: `pickUpdate(mid, me, d, TS)`. Picks are simultaneous: the honest UI shows the opponent's pick only once both exist. (A modified client could read it first; the pick is not commit-revealed in Phase 0.)
6. **Start.** Compute the start state `S0` (§7). Whoever sees both picks writes the start marker: the second picker merges it into its pick update (`{...pickUpdate(…), ...startUpdate(mid, me, toActOf(S0), digest(S0), TS)}`); if both picks are already in, either client writes `startUpdate(…)` alone. The first write wins; a permission error means the other client wrote it.
7. **Check the start marker:** `head.toAct === toActOf(S0)` and `head.h === digest(S0)`, else dispute `{seq: 0, why: 'start'}`. This also catches two clients built from different engines before any move.

Setup deadlines (rule-checked, §4.9): opponent never commits → `void noshow`; opponent commits but withholds its reveal → `claim noreveal` (the withholder loses, so walking away after seeing the seed costs the match); no pick in time → `void noancient` (no contest).

`crypto.subtle` (SHA-256) is missing on plain-http LAN origins, which are not secure contexts: ship a small JS SHA-256 fallback.

### 6.5 Moves

1. Only the pending player moves (`head.toAct === me`), except `concede`, `claimTimeout` and `claimAbandon` (§4.7). Dispatch is serialised per client: one move in flight.
2. `parseAction(action)`; apply it locally with `ctx = {now: serverNow(), online: true}`; if it is illegal, nothing is written.
3. `a = encodeAction(action)`, `h = digest(next)`, `toAct = toActOf(next)`, and when the game is over `claim = {w: next.winner, why: whyOf(next)}` (§6.7).
4. `update(ref(db), moveUpdate({mid, seq: head.seq + 1, by: me, t: action.t, a, h, toAct, claim}, TS))`: the write-once `actions/{actionKey(seq)}` and `head` with seq + 1 (and the claim) in ONE atomic update. Not `runTransaction`: a transaction writes one location, so the log would need a second, non-atomic write (D2 §4.3).
5. On a permission error the slot was taken or the head moved (for example the opponent's timeout claim landed first): drop the optimistic state, catch up from the log (§6.6) and decide again.
6. The client's authoritative state is the replay of the log with each entry's server `at` (§7); the optimistic apply in step 2 only gives immediate feedback.

### 6.6 Replay, catch-up and digest compare

On join or rejoin read `matches/{mid}` once, turn `actions` into pairs with `actionEntries()`, replay, then listen: child-added on `actions` from the next key (`orderByKey().startAt(actionKey(next))`), and value listeners on `head` and `result`.

Replay from `S0` (after checking the start marker, §6.4 step 7). For each `n = 1, 2, …` in order with no gaps, with `E` = `actions/{actionKey(n)}`:

1. `E.n === n`, `E.by` is `a` or `b`, `E.at` is a number, `E.h` has the digest format;
2. `decodeAction(E.a)` succeeds and its `t === E.t`, else dispute `parse`;
3. the writer was allowed, the head rule's check of §4.7 against the replayed state (`checkTurn`): `E.by === toActOf(state)`; or `t` is `concede` (either player) or `claimAbandon` (the rules check presence); or `t` is `claimTimeout` and `E.at - prevAt >= turnMs`, where `prevAt` is entry `n - 1`'s `at`, and for `n = 1` the later Ancient pick's `at` (`StartState.at`). Else dispute `toAct`. Once the state has a winner, step 4 refuses every entry instead;
4. `applyAction(state, E.by, action, {now: E.at, online: true})` succeeds, else dispute `illegal`;
5. `digest(newState) === E.h`, else dispute `digest`.

Step 3 is needed because a peer does not see every head. The previous mover writes `head.toAct`, the rules let that player move, and every move overwrites the head; a peer that was away (a reload, a reconnect, the catch-up after a refused write) reads only the latest one. A false `toAct` would let its writer take the actions of §7 out of turn, or claim the waiting player's timeout at the engine's deadline instead of `turnMs`, and then write a true `toAct` again. Step 3 finds the first entry it let through. No honest log fails it: the rules measure the waiting player's window from `head.at`, which is entry `n - 1`'s `at` (one update stamps both), or for entry 1 the start marker's `at`, which is at or after the later pick's.

At the tip (`n === head.seq`): `toActOf(state) === head.toAct`, else dispute `toAct`. If a claim exists: `claim.seq === head.seq`, `claim.h === head.h`, `claim.w === state.winner` and `claim.why === whyOf(state)`, else dispute `claim`.

**On any mismatch** (Phase 0 casual): write `dispute/{me} = {seq: n, why, at: TS}` (unless the claim is already final), save the debug log (§9), and end the match on screen as **No contest**. The dispute freezes the log.

### 6.7 Game end and the casual result

1. The move that ends the game carries the claim in the same update (§6.5 step 4): `{w, why, by, at, seq, h}`. Nobody can claim a win in the middle of a game, and the ending move cannot exist without its claim. A move that brings a player to zero and opens a final-blow window (§8) does not end the game, so it carries no claim (its `toAct` names the striker). The window's deciding move carries it instead, with `why: 'game'`: the striker's decline (`passPriority` on the window's empty stack), the claimed `finalBlow` timeout that applies the decline, or the pass (a claimed `stack` timeout's included) that resolves the window's stack. A `concede` or `claimAbandon` in a window ends the game with its own claim, as anywhere else.
2. The claimer's opponent replays the ending move and checks the claim (§6.6). If everything agrees, its client writes `ok/{me} = TS` automatically; otherwise it disputes.
3. The claim is **final** with the opponent's `ok`, or once the opponent's match presence has been off for `abandonMs`, or once `confirmMs` has passed while the opponent was online (FINAL, §4.9). Forfeits (`abandon`, `noreveal`) are final at once. Clients show it with `matchOutcome()`: `claimed` (waiting for confirmation), `final` (Victory or Defeat), `nocontest` (a void or a dispute).
4. Once a claim, void or dispute exists, each client deletes its own `active/{me}` (the other participant may delete it too) and returns to the lobby. Its queue entry is long gone (§6.2 step 5).

`whyOf(state)` is `claimWhyFor(state.endReason)`. The reducer sets `endReason` (also the `gameOver` event's `why`) to one of `END_REASONS`: the engine wins `life`, `landscapes`, `imagination` and `finalBlow` (`win` if none matched), plus `concede`, `afk` and `abandon`. `concede`, `afk` and `abandon` map to themselves and every other win to `game`. There are no draws: the engine always names a winner. The one end without a winner, the pregame abort (`aborted: {why: 'noancient'}`), cannot happen in an online log (§7); `claimWhyFor('noancient')` is `null`.

### 6.8 Timeouts and AFK

The reducer (`game/pending.ts`, `actions/turn.ts`) decides who is pending, the deadline and the default. It recomputes the deadline whenever the pending player acts or a timeout is claimed; online, every move that does not end the game is one of those, so the engine's deadline runs from `head.at` (from the later Ancient pick before the first move).

| Pending kind | Who | Timer | Default when the timeout is claimed | Counts toward AFK |
|---|---|---|---|---|
| `discard` | the player who owes a discard | priority (`turnShownMs`) | discard the last card in hand | yes |
| `finalBlow` | the striker, while its final-blow window's stack is empty (§8) | priority | pass: the decline, which ends the game | yes (moot: the default ends the game) |
| `stack` | the priority holder | priority | log "Priority timed out — auto-passed." and pass | yes |
| `damageChoice` | the turn player | priority | additive damage | yes |
| `blocks` | the defender | blocks (`turnShownMs`) | `finishBlocks` | yes |
| `predamage` | the priority holder | priority | pass | yes |
| `respond` | the non-turn priority holder | priority | pass (priority returns) | yes |
| `early` (replenish, draw) | the turn player | early (`earlyMs`) | `advancePhase` | no |
| `main` | the turn player | priority | `advancePhase` | yes |
| `pregame` | players without an Ancient | pregame (`ancientMs`) | abort, no contest | no (never online, §7) |

- **Who may claim:** the pending player at any time; anyone else only once `ctx.now >= deadline.at` and the stored deadline matches who is pending. The rules add the server-time window for the waiting player (`now - head.at >= turnMs`, §4.7).
- **The pending player's own client** writes `claimTimeout` (it is `toAct`) when the shown deadline `head.at + turnShownMs` passes on `serverNow()`. In the replenish and draw steps it sends `claimTimeout` after 1 s, which is today's early auto-advance: a `claimTimeout` leaves the AFK count alone, whereas an `advancePhase` would count as voluntary and reset it.
- **The waiting player's client** writes `claimTimeout` automatically once `serverNow() >= head.at + turnMs`, if the pending player's client is gone. The engine applies the same default.
- **AFK:** every accepted action except `claimTimeout` and `claimAbandon` resets the actor's count. A claimed timeout of a counting kind adds one to the idle player's count, and the claim that brings it to `afkLimit` (3) makes the other player the winner (`afk`); that move carries `claim {w: the other player, why: 'afk'}`. There is no forfeit when the default itself ends the game (the move then carries the game's own claim, §6.7), nor while a final-blow window is open after the default, one that the default just opened included: the window decides the game (§8). AFK forfeits are online only.
- **A final-blow window** (§8) waits on the striker as `finalBlow` only while the window's stack is empty. Once the striker has cast a blow, the window's stack is the `stack` kind like any other: it names the priority holder (the striker after each blow, its own or the opponent's answer; the opponent after the striker's pass), and its default is a pass.

### 6.9 Abandon

- A player's match presence goes off through its onDisconnect or when it leaves the match screen; `on: true` again (reconnect, return, or self-heal) stops the clock.
- The server notices a silent network drop only after a delay, so a vanished player is claimable `abandonMs` after that moment, not after the drop itself. A missing or stale presence never allows a claim (the rule needs `on === false` for `abandonMs`), which errs towards "still online".
- Once the opponent's match presence has been off for `abandonMs`, the present player's client automatically writes `claimAbandon` with `claim {w: me, why: 'abandon'}` in one move update (rule 4 of §4.7). It is final at once.
- Before the start marker, presence does not matter: `noshow`, `noreveal` and `noancient` cover the handshake. The reducer also refuses `claimAbandon` before both Ancients are picked, so a disconnect during the picks ends as the no-contest `void noancient`, the online form of the engine's pregame abort.
- `claimAbandon` is online only; the engine trusts the rules for presence and makes the actor the winner (`abandon`).

### 6.10 Reload and rejoin

1. After sign-in, read `active/{me}`. None: go to the lobby.
2. Read `matches/{mid}` once. If `result` holds a claim, void or dispute: show the outcome (confirm with `ok` first if you are the claimer's opponent and the claim checks out), clear the lock, go to the lobby.
3. Otherwise rejoin match presence (§4.6) and resume. In the handshake, use the stored secret; if it is gone you cannot reveal, and you lose by `noreveal`. In play, replay from `S0` checking every digest (§6.6), then listen from the next key.

### 6.11 Leaving

- **Exit to lobby (the game stays active):** match presence `on: false`; the opponent may claim `abandon` after `abandonMs`. Coming back within that time continues the match.
- **Concede:** a `concede` move with `claim {w: opponent, why: 'concede'}`.

## 7. What the engine must guarantee (for `rng`, `reduce-a`, `reduce-b`, `match-core`)

- **Genesis:** `createInitialGameState(mid, meta.a, meta.b, 100, 100, {seed, now: meta.at, cfg: onlineGameConfig()})` (`CreateGameOptions` of `engine.ts`; `seed` from §6.4). Card ids run `c0`…`c63` for `a` and `c64`…`c127` for `b`. `cfg` is part of the state and its digest, so both peers must use exactly `onlineGameConfig()` (§3; with the production limits it equals `defaultGameConfig(true)`), and tests pass `onlineGameConfig(TEST_LIMITS)`.
- **S0:** apply `selectAncient` for `a` with `ctx = {now: anc[a].at, online: true}`, then for `b` with `{now: anc[b].at, online: true}`. Always `a` first. Both picks happen before the log starts, so the `pregame` pending kind and its abort never occur in an online log; the handshake's `void noancient` replaces them.
- **Replay:** action `n` is applied with `applyAction(state, E.by, action, {now: E.at, online: true})`. `applyAction` runs `parseAction` first.
- **Timeless digest:** `h` = `digest(state, {timeless: true})` (`game/digest.ts`: drops `startedAt` and `deadline.at`), for the start marker and every move. The writer computes `h` and `toAct` before the server assigns `at`, using its `serverNow()` estimate, while peers replay with the server's `at`; the deadline recomputed from `ctx.now` therefore differs by the latency between them, and only a digest without it can agree. `toActOf()` must not depend on `ctx.now` either. Legality may depend on `ctx.now` only through the `claimTimeout` deadline gate (the reducer's only use today), and the rules keep `turnGraceMs` of margin beyond it.
- **toActOf(state):** `''` when the state has a winner; otherwise the single actor of `getPending(state)`. While the game runs online, `getPending` names exactly one actor (every post-start kind has one).
- **Turn ownership:** online (`ctx.online`), once both Ancients are chosen, the reducer refuses every action whose actor is not `getPending(state).actors[0]`, with the reason `it is not your turn`. The exceptions are `concede`, `claimTimeout` and `claimAbandon`, which keep their own gates (rules 2–4 of §4.7). The check comes after the action's own gate, so a move that is illegal anyway keeps that gate's reason. Actions that the local game allows at any time (sacrifices, ritual add and remove, a held ritual target, Grow's reselect) are therefore available online only while that player is `toAct`. Local play is unchanged.
- **A forced discard:** until it is made, the player who owes it may only `discard`, `concede`, `claimTimeout` or `claimAbandon`. `claimAbandon` is accepted in every state where `concede` is, a discard owed by either player and a final-blow window included; it is refused only before both Ancients are picked (§6.9). Its window stays the rules' (rule 4 of §4.7: the opponent's match presence off for `abandonMs`).
- **A final-blow window** (`GameState.finalBlow`, §8), in both modes: while a window is open the reducer accepts only the final blow's moves. The striker may harvest (`sacrificeLandscape`), cast an Ignite or Spike from its hand at the opponent (`playCard`), and pass (`passPriority`; on the window's empty stack the pass is the decline). The opponent may act only once it holds priority, after the striker's pass, and then only cast an Ignite or Spike at the striker, harvest while it is below 1 WP, or pass. Every other action is refused, except `concede`, `claimTimeout`, a forced `discard` and, online, `claimAbandon`, which stay open to both players under their own gates. The window's gate comes right after the forced-discard gate, before the action's own gate; a move it lets through still needs that gate (priority, for instance) and, online, turn ownership.
- **Ending:** the reducer sets `winner` and `endReason` (§6.7); an online log never ends with `aborted`.
- **Events** (`game/events.ts`): each accepted action returns its events in a fixed order: `log` (the lines it appended), `popup` (the ritual popup it raised), `timeout` (one per idle player of a claimed timeout, with the pending kind), `gameOver` (`winner`, and `why` = `endReason`). Peers derive the same events from the same action, so each client shows them once per seq.
- `GameState.seq` is the reducer's own counter and need not equal `head.seq` (the two setup picks advance it).
- No `Math.random`, `crypto.randomUUID` or `Date.now` on any replay path.

## 8. Online-only rule differences

Local Willow games keep master's behaviour, apart from the win check and the final-blow window at the end of this section, whose gate (§7) applies locally too: during a window the striker may only harvest, strike or pass, and the opponent may act only once it holds priority, and then only race, so it can no longer harvest or move ritual cards without priority. Online games (`ctx.online === true`) differ as follows.

1. **Turn ownership.** Only `head.toAct` moves, except `concede` (any time), `claimTimeout` and `claimAbandon`. Actions that the local UI allows at any time are available online only while you are the pending player. The online reducer enforces this (§7), and replay checks the writer of every entry (§6.6 step 3).
2. **Ownership checks.** Every card id in an action must be in the acting player's own zones as that action requires.
3. **Blocks continue after the stack resolves.** A spell cast during blocks no longer ends the blocks step; the defender ends it with `finishBlocks` (D3 R1).
4. **Strict Wasp payment.** Wasp's alternate cost (`pay`) is required online, for both players (D3 R2).
5. **AFK and abandon** exist only online (D3 R6). A present player may claim abandon while it owes a forced discard too (§7).
6. **Ancient picks** happen in the handshake, simultaneously, within `ancientMs`; without a pick the match ends as no contest (D3 R7).
7. **Deadlines** are server-clock deadlines (§6.8); local pause and breakpoints do not exist online.
8. **The first player** comes from the joint seed.

**The win check and the final blow, in both modes** (the owner's rules C3 and C4, and the owner's 0 WP rules, 3 Dec 2026; local Willow games change too):

- **Hitting zero.** Paying your last WP is not hitting zero: the game goes on. A player hits zero when damage leaves them below 1 WP (a spell, an Ancient, combat, Study, the Double Cancel Spike, a ritual Ignite), even if they were already at 0 after paying, or when they are below 1 WP and the stack is empty. A payer is therefore judged as soon as the last entry leaves the stack empty, before any stack ritual or STACK WAR, or at once after a payment that does not use the stack, such as Evolve.
- **The last card.** The player who put the last card on the stack is the player of the newest entry in the stack's history: the cards put on the stack since it last resolved in full, emptied cards included. With no such card, the turn player counts as the last.
- **The check, in order.**
  1. A winner exists, or a final-blow window is open: nothing changes. A window is decided at its end.
  2. Both players are below 1 WP: completed wins do not count. If nobody hit zero now, play goes on. Otherwise FINAL BLOW: the stack is emptied, and "priority switches" to the player who did not put the last card on the stack. That player gets the window if it can strike; otherwise the player who put the last card wins (`finalBlow`).
  3. Otherwise, completed wins, and the seat never decides (C3): ten landscapes, then Imagination (five Field of Imagination uses), each looked at for both players, so a completed win beats being at 0 WP. Two players who complete the same condition in one check are split by the last card.
  4. Otherwise, if a player hit zero now: the stack is emptied, and that player gets the window if it can strike; otherwise the other player wins (`life`).
- **Emptying the stack.** Every card still on the stack goes to its owner's yard without resolving, like a countered card. WP already paid is not refunded. The stack's history stays (the last card counts emptied cards). The stack's round of passes, its STACK WAR draw and a held ritual target go with it; opening a window also drops a pending combat damage choice.
- **Where play stops.** A zero during the stack's resolution stops it there (a payer's, when the last entry leaves the stack empty, included), and so does a completed win (ten landscapes, or Imagination): no further entry resolves, and the resolution's own last steps (the stack rituals, the STACK WAR draw, the history clear and its priority reset) do not run. At a zero the rest of the stack is emptied with its passes (above), and a window gives the striker priority with a fresh round; under a completed win the cards stay on the stack unresolved, and so does its round of passes. After the entries, only the Double Cancel Spike's +2 can still bring a player to zero (one that was at 1 WP or more until then), and that zero skips STACK WAR, the history clear and the priority reset too. When the stop ends the game, a `passPriority` that resolved the stack at pre-damage or at blocks, outside a window, still reopens priority, as it does when nothing stops the resolution: it clears the passes and gives priority to the turn player at pre-damage, and at blocks to the defender online, since blocks continue after the stack resolves (§8.3), while locally at blocks the step moves on to pre-damage, with priority to the turn player. Anywhere else, in the other steps and phases or when `advancePhase` resolved the stack, nothing reopens priority after a stop that ends the game: the turn player holds it, over the passes the stop left. Nor does anything reopen it once a window's stack has resolved (below), in any step, pre-damage and blocks included: the window's decision ends the game with the two passes that resolved that stack still recorded and priority on the turn player. Locally, a zero or a completed win while `advancePhase` resolves the stack (moving into combat, or ending the turn) leaves the phase and the turn where they are; online `advancePhase` is refused while the stack has cards.
- **The final-blow window** (`GameState.finalBlow = {uid, both}`: `uid` is the striker; `both` is true when the opponent was below 1 WP too when it opened). It opens only when the striker can leave the opponent below 1 WP with Ignites or Spikes from its hand, paid with its WP plus the landscapes it harvests (+1 WP each). The striker holds priority and keeps it after each of its blows, so nobody can respond, and it may cast several before it passes. Its pass on the window's empty stack declines, and so does a claimed `finalBlow` timeout (§6.8). After the striker's pass the opponent may only race it (§7): cast an Ignite or Spike at the striker, harvesting to pay only while it is below 1 WP, after which the striker gets priority back; or pass. The window's stack resolves card by card, last in first out, with no zero check, no stack ritual and no STACK WAR.
- **The window's decision**, on the decline or once the window's stack has resolved: an opponent at 1 WP or more that was not below 1 when the window opened wins (`life`); otherwise the player who put the last card on the stack wins (`finalBlow`). The striker's own WP never counts.
- **C3 kept for landscapes.** A tenth landscape that lands while its player is at 0 WP still wins, unless the opponent is below 1 WP too (step 2). A Grow still on the stack when someone hits zero is emptied with the rest.
- **Imagination needs at least 1 WP.** The fifth Field of Imagination use is refused below 1 WP; uses one to four are unchanged.
- **C4 narrowed.** `ritualRemove` runs the win check only when the returned card is a landscape that makes ten: that move ends the game as the check decides (`landscapes`, with its claim, §6.7). Returning any other card decides nothing.

All of these belong to protocol version 1: every v1 client decides winners this way. A client without them would disagree on that move's digest, and the match would end as no contest (§6.6).

## 9. Client storage and the debug log

- `SECRET_STORAGE_PREFIX + mid`: the commit secret (64 hex). Written before the commit; deleted once the match has a result.
- `DEBUG_STORAGE_PREFIX + mid`: a JSON debug log saved when a match ends as no contest; the newest `DEBUG_LOGS_KEPT` (5) are kept. Fields: `v` (PROTOCOL_VERSION), `mid`, `me`, `savedAt` (local ms), `why`, `seq`, `meta`, `setup`, `head`, `actions` (raw, as read), `presence`, `result`, `digests` (this client's digest per seq), `userAgent`. Also logged with `console.warn('[scape] no contest', …)`. Phase 0 keeps debug logs on the device; server-side dispute review is P1.

## 10. What Phase 0 guarantees, honestly

**The rules guarantee:** who wrote each record (`by === auth.uid`, participants only); consent to pairing (both queued, unclaimed, online; one active match each); write-once move order (seq + 1, action and head in one update, frozen once any result exists); turn ownership (only `toAct`, except concede, timeouts after `turnMs` and abandon after `abandonMs`); server-time stamps and every deadline; that a game-over claim arrives only with its ending move, and that a forfeit claim really timed out; that a result is final only with the opponent's consent, their long absence, or their silence while online; sizes and shapes of every write.

**The peers guarantee** (an honest opponent who is online): every move is legal, both states agree (digest), `toAct` and the claimed winner are right, the reveal matches its commit, and the start state is right. A violation ends a casual match as no contest with a debug log.

**Not guaranteed:** hidden information (either player can derive both hands and the deck order with DevTools; the honest UI hides them; only a paid server dealer fixes this); the secrecy of the Ancient pick (not commit-revealed); collusion between two accounts; read floods that burn the Spark download quota (rules cannot rate-limit reads); the 100-connection Spark cap.

## 11. Changing this contract

- Code and document change together. The doc-sync test fails if the constants, vocabularies or path tables drift from `contract.ts`.
- Add exports; never rename them (other agents import them).
- Bump `PROTOCOL_VERSION` for any incompatible change: paths, keys, shapes, encoding, rules, or anything that changes how a log replays (engine rules, RNG consumption, ids, digest). Old and new clients then never pair. Until the first online release, a rule change that alters replay stays at v1, because every client of that release carries the same rules; from the first online release on, every such change bumps `PROTOCOL_VERSION`.

## 12. Open risks (from the spike)

| Risk | What it means here | Guard |
|---|---|---|
| Emulator vs production | The rules facts of §1 were verified on the RTDB emulator only. The Auth emulator is a reimplementation, so the post-link `sign_in_provider` value is the least certain fact (P1 only). | Re-check in the launch smoke test with two real accounts; fallback for P1 guests: `auth.token.email != null`. |
| Silent network drops | Not tested on the emulator. The server fires onDisconnect only once it notices the dead connection. | `abandonMs` counts from the fire time; a missing or stale presence never allows an abandon claim. |
| Silent onDisconnect drops and late fires | A fired write that fails its rules is dropped without notice; a late fire from a dead earlier connection can mark a reconnected player offline. | Presence rules read nothing that changes during a session; clients self-heal their own presence (§4.1, §4.6). |
| Rules size | The emulator enforces no limit, and one huge expression crashed it on 3 Dec. Firebase documents 256 KiB for rules. | The generator asserts the whole file < 256 KiB and each expression < 16 KiB, and never PUTs oversized rules to the shared emulator. |
| Not yet exercised | The spike tested the move compare-and-set (D2 §3.3(e)) but not META_OK, setup or result rules. | The `rules` agent's allow and deny tests for every branch of §4. |

## 13. Left to P1 (not in Phase 0)

- Ranked play, accounts with verified email, exact Elo from `/config/elo`, `result/applied`, history, the leaderboard, SP and the wallet (D2 §3.3(f)–(g)); a separate ranked queue (`mm/r` or a protocol bump).
- `/config` reads: the §3 limits move to `/config/limits/*` and the version to `/config/version`; clients read them instead of the constants.
- Accounts: the guest test is `auth.token.firebase.sign_in_provider === 'anonymous'`; verified email is `auth.token.email_verified === true` (never `!== false`: guests have no claim). Upgrading with `linkWithCredential` keeps the uid and makes the provider `'password'` at once; call `getIdToken(true)` before the upgrade write anyway. Non-guest display names then follow the username rules.
- Rate limits (`/rate/{uid}/{kind}` with whitelisted kinds); rate-limiting unprompted disputes and flagging repeat disputers; `mod/disputes/{mid}/{uid}`; admin replay of disputed matches; server-side debug logs.
- Lobby, in-match and friend chat; profiles and usernames; moderation and staff paths.
- Commit-revealed Ancient picks; hidden information (a paid dealer, only if the owner asks).
- Pruning old matches; the packaged Electron (`file://`) check.

## 14. Changelog

- **v1, Thu 3 Dec 2026** (`contract` agent): first version, updated the same day with the rules spike's verdict (GO): its verified facts replace the provisional spike caveats; the action log uses `s` + 6-digit keys (`actionKey(n)`) instead of integer keys; rule prose guards possibly-missing data with `exists()`; presence states the onDisconnect re-check, silent drops and the client self-heal. Changes from D2: Phase 0 is casual only (no ratings, no `/config` reads; limits hard-coded); a start marker at head seq 0 written with the second pick, so every move follows the same turn rule and the first move's timeout is rule-checked; no queue heartbeat and no rating `r` in queue entries; Ancient picks carry `at`; `noancient` is a no-contest void (D3 R7) and a `maxseq` void exists; the ending move and its claim go in one update, and FINAL needs the opponent's ok, their absence for `abandonMs`, or `confirmMs` while they are online (the critique's fix); concede, timeout and abandon claims are cross-checked against the ending action's type; `turnMs` 45 s is split into the shown 30 s plus 15 s of grace; the action type at `actions/{key}/t` uses this vocabulary's names (`claimTimeout`, not D2's `timeout`) and is up to 32 characters; presence carries the guest name. Reconciled the same day with the engine branches, whose behaviour wins: the replenish and draw timer is `earlyMs` (10 s, `defaultGameConfig(true)`), not `turnShownMs`; `END_REASONS` and `claimWhyFor()` follow the reducer's `endReason`; §6.8 follows the reducer's pending kinds, defaults and AFK counting; `claimAbandon` is refused before both picks; the seed is 16 bytes (`rng.ts`); `h` is the timeless digest; genesis carries no `v` field.
- **v1, Thu 3 Dec 2026** (`integrate` agent): recorded what the generated rules enforce beyond the first text (`bot-demo/tools/rules/README.md`). Every honest client already passes these, so `PROTOCOL_VERSION` stays 1. Lobby presence accepts an offline fragment `{on: false, at}` without `n` or `st`, because the emulator checks an armed `onDisconnect().update()` child by child (§4.1; match presence therefore arms `set()`, §4.6). A `concede` or `claimAbandon` move must end the game, with its claim in the same update (§4.7). `claimAbandon` needs ABANDON_OK whoever writes it, the pending player too; a missing presence row never qualifies, and no abandon claim exists before the start marker (§4.7, §4.9). An `afk` claim cannot name the idle player as the winner (§4.9). `t` must be one of `ACTION_TYPES`, and `a` must begin with `{"t":"<t>"`, no longer a "should" (§4.8). Claims, voids and disputes exclude each other within one update too, not only on root (§4.9). `active/{uid}` may be cleared in the same update as the result (§4.3). Added `LOBBY_QUERY_MAX` (200) and `QUEUE_QUERY_MAX` (100), the query caps the rules hard-code, to `contract.ts` and §3.
- **v1, Thu 3 Dec 2026** (`fix-toact`, after the engine review): turn ownership is checked for every entry, not only at the tip. Online, once both Ancients are chosen, the reducer refuses any action from a player who is not `getPending(state).actors[0]`, except `concede`, `claimTimeout` and `claimAbandon` (§7, §8.1). Replay checks each entry's writer against `toActOf` of the state before it, and the waiting player's `claimTimeout` against `turnMs` since the previous entry (§6.6 step 3, dispute `toAct`). A false `head.toAct` that a peer never saw therefore no longer passes a resume or a catch-up. `PROTOCOL_VERSION` stays 1: nothing is deployed, and honest clients already move only as `toAct`.
- **v1, Thu 3 Dec 2026** (`fix-mm`, after the lobby review): a new limit `queueMaxAgeMs` (600000 ms; test 10000): anyone may delete a queue entry that old, whatever its owner's presence says, because presence rows need no connection and about 100 entries whose owners only claimed to be online could fill the queue query for good (§3, §4.2). Clients leave such entries out and delete them, also while the online list is capped, and a client whose entry is outside the full queue query also reads from its own position with `startAt` (§4.2 now says the query rule allows it; it always did) (§6.2 step 3). An honest player who waits `queueMaxAgeMs` is deleted and writes a new entry, losing its place. §6.2 steps 2 and 4 now spell out the own-claim watch (a claim on your entry while `active/{me}` names no match: delete the entry and write a new one) and that the local copy of an unanswered pairing update decides nothing. `PROTOCOL_VERSION` stays 1: the rules only allow more, and an honest client from before is refused nothing.
- **v1, Thu 3 Dec 2026** (`fix-engine`, the owner's rules C3 and C4 after the engine review): the win check no longer depends on the seat, and `ritualRemove` runs it (§8). Before, `checkWinConditions` looked at player1's landscapes, player2's 0 WP and player1's Imagination before anything of player2's, so one position could end either way depending on the seats; and a tenth landscape returned from the ritual zone counted only at the next move that checked, possibly the opponent's. Now FINAL BLOW still comes first, then ten landscapes, then Imagination, each for both players, then 0 WP; two players completing the same condition at once are split by FINAL BLOW's rule. Ranking Imagination above 0 WP is inferred from the owner's rule, which names landscapes. Local Willow games change too. `PROTOCOL_VERSION` stays 1: nothing is deployed, so every v1 client has these rules (the reasoning of `fix-toact` above). §11 now states that rule: until the first online release, a rule change that alters replay stays at v1; from that release on, every such change bumps `PROTOCOL_VERSION`.
- **v1, Thu 3 Dec 2026** (`fix-engine`, for `match-resilience`'s R1): a player who owes a forced discard may claim an abandoned match (§7). The reducer's discard gate let the owner of a discard only `discard`, `concede` or `claimTimeout`, while the rules let either participant write `claimAbandon` once the opponent's match presence has been off for `abandonMs`; with the owner's AFK rule holding a present player's own match-ending timeout, such a match could hang. `claimAbandon` is now accepted in every state where `concede` is; before both Ancients are picked it is still refused (§6.9). Unchanged: the abandon window (the rules' rule 4 and the abandon claim, replay's writer check, the client's timing), and the waiting player's `claimTimeout` during the opponent's discard, which the reducer already accepted from the engine deadline (`turnShownMs`), before the rules allow it at `turnMs`. `PROTOCOL_VERSION` stays 1 (§11).
- **v1, Thu 3 Dec 2026** (`zw-online`, the owner's 0 WP rules and FINAL BLOW; plan approved 11:01): a player who drops below 1 WP no longer simply loses (§8). Paying your last WP is not hitting zero; damage that leaves a player below 1 WP is, and so is being below 1 on an empty stack (a payer is judged when the last entry leaves the stack empty, before any stack ritual or STACK WAR). At a zero the stack is emptied into the yards unresolved and its resolution stops there, and the player at zero gets a final-blow window if Ignites or Spikes from its hand, paid with its WP and harvested landscapes, can bring the opponent below 1 WP: nobody responds while it strikes; after its pass the opponent may only race it; and unless the opponent ends at 1 WP or more, having been at 1 or more when the window opened, the player who put the last card on the stack wins. When both players are below 1 at once, the window goes to the player who did not put the last card (the published FINAL BLOW). The window's gate applies in both modes (§7, and §8's first line): `concede`, `claimTimeout` and a forced `discard` stay open in a window, and `claimAbandon` stays accepted wherever `concede` is, windows included (§7). A new pending kind, `finalBlow`, waits on the striker while the window's stack is empty, with the decline as its default, and no AFK forfeit happens while a window is open, one that a timeout's default just opened included (§6.8); the move that opens a window carries no claim, and the window's deciding move carries `why: 'game'` (§6.7). Also in §8: the fifth Field of Imagination use needs at least 1 WP, C3 stays for landscapes, and `ritualRemove` runs the win check only for a returned landscape that makes ten (C4 narrowed). A completed win (ten landscapes, or Imagination) stops the stack's resolution as a zero does, but the cards under it stay on the stack unresolved; after either, the resolution runs no stack ritual, STACK WAR draw, history clear or priority reset of its own (when the stop ends the game, a `passPriority` that resolved the stack at pre-damage or at blocks, outside a window, still reopens priority afterwards), and locally, when `advancePhase` resolves the stack, the phase and the turn stay where they are. The client holds its own `finalBlow` claim while its abandon claim is pending, as it holds the claim that would end the match by AFK (`match/online/deadlines.ts`). Unchanged: every vocabulary of §3 (`ACTION_TYPES`, `END_REASONS`, `CLAIM_WHYS` among them), the action encoding of §5, and `database.rules.json` (`npm run rules:check`). `PROTOCOL_VERSION` stays 1: nothing is deployed, so every v1 client has these rules (§11).
