# Scape chat, friends and moderation: the social contract

Part of protocol version 2. Written Thu 17 Dec 2026 by the `social-contract` agent (Phase 1, Wave 1).

| | |
|---|---|
| Code | `willow/src/net/social-contract.ts` (paths, ring sizes, vocabularies, value shapes, update builders) |
| Tests | `willow/test/contract/social-contract.test.ts` (behaviour), `willow/test/contract/social-doc-sync.test.ts` (keeps the machine-readable tables below equal to the code) |
| Rules | `willow/tools/rules/lib/{social,chat,mod}.mjs`, generated into `database.rules.json`; the shared macros are in `lib/expr.mjs` |
| Rules evidence | The Phase 1 rules spike, `willow/tools/rules/spike-p1/VERDICT-P1.md` ("VERDICT-P1"), items A4, A8, A10, A12, A13, B1 and B4 (§10) |
| Companion | `docs/multiplayer/CONTRACT.md` holds accounts, ranked play, matches, disputes (`mod/disputes`) and `/config`. Its §1 (how the rules language behaves) and §2 (uids, match ids, usernames) apply here too, and so do its words **root** (the database before the update) and **NR** (the database after the whole update). |
| Precedence | For the paths below this document wins over the plan's drafts. Change it together with the code (§9). |

## 1. Scope and principles

Phase 1 adds lobby chat, in-match chat, friends, friend requests, direct messages (DMs), blocks, reports and moderation, on the free Spark plan. There is no server: everything below is a client write that a security rule checks.

- **Guests read the lobby and send emotes in their own matches. Only posters write text** (the words are defined below).
- **One act is one update.** Every limited act carries its own rate stamp, and every staff act its log entry, in the same multi-path update. The rules refuse the act without its companion. The builders of §5 return the complete map, so nothing can be forgotten.
- **The rules assign the order.** No list is sorted by a value that a player could choose. Messages are numbered through their chat's head; requests, reports and log entries are sorted by `at`, which must equal `now`. Push keys are made by clients, so no list here is ever sorted by key.
- **Rings, not clean-up.** Each chat keeps a fixed number of messages, and a new one overwrites the oldest. Storage is bounded without a server job.
- **Evidence stays.** Nobody deletes a DM or an in-match message. Staff delete lobby messages only, and the log keeps the text.
- **No rule here reads presence.** A player writes its own presence row and can claim anything there, so online status is for display only.
- **Missing data closes.** A missing `/config` value or lobby head refuses the act it belongs to. Every possibly-missing value is guarded before it is compared (CONTRACT §1, fact 4).

New top-level names: `rate`, `chat`, `mchat`, `dm`, `dml`, `friends`, `freq`, `blocks`, `prefs`, `mod`, `admins`, `mods`. None is a legacy Scape name (CONTRACT §1); all of them belong in the launch collision check.

**Words used below.** The rules define each one once, as a macro in `lib/expr.mjs`.

| Word | Meaning | Macro |
|---|---|---|
| guest | signed in anonymously | `GUEST` |
| account | signed in with email and password | `ACCOUNT` |
| poster | an account with a verified email whose inbox is claimed: `em/{key of its address}` is its uid. One account per inbox. | `POSTER` |
| admin, mod, staff | `admins/{auth.uid} === true`; `mods/{auth.uid} === true`; either | `ADMIN`, `MOD`, `STAFF` |
| not muted | `mod/s/{auth.uid}/mu` is missing, or is a number at or before `now` | `NOTMUTED` |
| stamped (kind, x) | this same update writes the writer's `rate` row of that kind: NR `rate/{auth.uid}/{kind}/at === now`, root `…/at !== now`, and NR `…/x` equals x where one is given. The root check keeps two updates that land in the same millisecond from sharing one stamp. | `BUMPED` |
| text (limit) | a string of 1 to `limits/{limit}` UTF-16 units, never more than `TEXT_HARD_MAX`, that matches `TEXT_RE`: one line with something visible in it (§2) | `TEXT` |
| today | the UTC day number of `now`, `(now - now % 86400000) / 86400000` | `DAY` |

"Config" keys such as `limits/chatMs` are paths below `/config`.

## 2. Identifiers and formats

| What | Format | Code |
|---|---|---|
| uid, match id, username | As in CONTRACT §2. A test keeps the two repeated formats equal to `contract.ts`. | `SOCIAL_UID_RE`, `PUSH_ID_RE` |
| Report id, log id | An RTDB push id, 20 characters: `push(ref(db, REPORTS_ROOT)).key`, `push(ref(db, MODLOG_ROOT)).key`. A log id that begins with `g` is refused; every push id made before the year 2109 begins with `-`. | `PUSH_ID_RE`, `modLogPath(id)` |
| Deletion log id | `g` and the deleted lobby message's number: `g1007` | `delLogId(s)` |
| Message number `s` | An integer from 1. The rules assign it: the head's number plus 1. | |
| Slot | `k` and `s % size`: `k0` to `k{size - 1}`. Never an integer key, which `val()` would turn into an array. | `ringSlot(s, size)`, `SLOT_RE` |
| DM thread | The two uids as two path segments `{lo}/{hi}`, with `lo < hi` as JavaScript compares strings: digits, then `A`–`Z`, then `a`–`z` (so `Bob` comes before `alice`). | `dmPair(u, v)` |
| Message text | One line with something visible in it, as below. Its length counts UTF-16 units, in the rules and in JavaScript alike: most letters are 1, most emoji 2 or more. | `TEXT_RE`, `isMessageText(v, maxLen)` |
| Emote | A word of `EMOTES` between colons: `:gg:` | `EMOTE_RE`, `emoteText(e)`, `parseEmote(t)` |
| Day | The UTC day number, `utcDay(serverNow())` of `contract.ts` | |
| End of a sanction | Milliseconds since the epoch, or `SANCTION_FOREVER` | |

**Message text.** `TEXT_RE` is `/^[^never]*[^blank][^never]*$/`, built from two lists of UTF-16 units:

<!-- social-text:begin -->
| List | Units | What it does |
|---|---|---|
| `TEXT_NEVER_RANGES` | U+0000-001F, U+007F-009F, U+2027-202F | Refused anywhere in a message: line breaks, tab, NUL, escape and the other controls, the line and paragraph separators, and the direction overrides. |
| `TEXT_BLANK_RANGES` | U+0000-0020, U+007F-00A0, U+1680, U+2000-2010, U+2027-202F, U+205F-2070, U+3000, U+FEFE-FF00 | Not enough on its own: a message needs at least one unit outside these. Adds every space and zero-width character. |
<!-- social-text:end -->

- **U+202F and U+2027 are refused too.** U+202F is the narrow space that browsers put into formatted times ("3:45 PM"), so pasted text can contain it: clients turn it into a plain space before they check the text (§6.1). U+2027, a hyphenation point, is lost because a range in a rules regex can't begin with U+2028.
- **In the rules, write `re(TEXT_RE)`.** The lists are data and the pattern holds the characters themselves, because a rules regex reads `\n`, `\x1f` and `\u0000` as plain letters and has no `\s` (§10, A13). The generator must write every character outside ASCII as `\uXXXX` into `database.rules.json`, or the file holds invisible characters.
- Every script passes, with accents, combining marks and emoji, joined ones too. Invisible characters inside a visible text also pass, and so does a text made only of a few characters that look empty (U+3164, U+2800, U+00AD); the screen deals with both (§6.5).

## 3. Constants, `/config` keys and vocabularies

Ring sizes and query caps build slot keys and read rules, so they are compiled into the rules and never read from `/config`. Treat the ring sizes as fixed once the game is live. `RINGS` holds the three sizes. Tests use `TEST_RINGS`, so that a few writes wrap a ring: build the test rules from it and pass the same object to the builders.

<!-- social-constants:begin -->
| Name | Value | Test value | Unit | Enforced by | Meaning |
|---|---|---|---|---|---|
| `LOBBY_RING` | 500 | 8 | slots | rules, clients | Messages the lobby keeps (`RINGS.lobby`). |
| `DM_RING` | 100 | 4 | slots | rules, clients | Messages each pair of players keeps (`RINGS.dm`). |
| `MCHAT_RING` | 32 | 4 | slots | rules, clients | Messages each match keeps (`RINGS.mchat`). |
| `LOBBY_WINDOW_MAX` | 50 | 50 | messages | rules, clients | Largest `limitToLast(n)` on `chat/g/m`. |
| `DM_WINDOW_MAX` | 50 | 50 | messages | rules, clients | Largest `limitToLast(n)` on one thread. |
| `DM_LIST_QUERY_MAX` | 50 | 50 | chats | rules, clients | Largest `limitToLast(n)` on a player's list of chats, `dml/{uid}`. |
| `FREQ_QUERY_MAX` | 50 | 50 | requests | rules, clients | Largest `limitToLast(n)` on incoming friend requests. |
| `REPORTS_QUERY_MAX` | 100 | 100 | reports | rules, clients | Largest `limitToLast(n)` on `mod/reports`. |
| `MODLOG_QUERY_MAX` | 200 | 200 | entries | rules, clients | Largest `limitToLast(n)` on `mod/log`. |
| `TEXT_HARD_MAX` | 500 | 500 | UTF-16 units | rules, builders | No message is longer, whatever `/config` says. |
| `NOTE_MAX_LEN` | 200 | 200 | UTF-16 units | rules, builders | Longest `why` of a mute or ranked ban, and longest `note` of a report. |
| `RATE_TARGET_MAX_LEN` | 128 | 128 | characters | rules | Longest `x` in a rate row. |
| `SANCTION_FOREVER` | 253402300799000 | 253402300799000 | ms | builders | The end of a permanent mute or ranked ban (31 Dec 9999). |
| `MUTE_MS.h1` | 3600000 | 3600000 | ms | staff client | Mute for 1 hour. |
| `MUTE_MS.h24` | 86400000 | 86400000 | ms | staff client | Mute for 24 hours. |
| `MUTE_MS.d7` | 604800000 | 604800000 | ms | staff client | Mute for 7 days. The fourth choice is permanent. |
| `REQUEST_MAX_AGE_MS` | 2592000000 | 2592000000 | ms | clients | Friend requests older than this (30 days) are hidden, and the recipient's client deletes them. |
<!-- social-constants:end -->

The tunable limits live in `/config`. Their values, for production and for tests, are in the `/config` seed of `contract` (`willow/tools/config/`), which is the only place that holds them. `FEATURE_LIMITS` says which limits each feature needs, for the rules and for the client; a test compares it with what the rules read. The keys this area reads:

<!-- social-config:begin -->
| Key below `/config` | What it limits |
|---|---|
| `flags/chat` | Lobby posting is open (`true`). |
| `flags/chatRead` | Who may read lobby messages: `all`, `accounts` or `none`. |
| `flags/dm` | DMs are open (`true`). |
| `flags/challenge` | Challenges to friends are open (`true`; CONTRACT §4.20). |
| `limits/chatMs` | Lobby: shortest time between two posts by one account. |
| `limits/chatDay` | Lobby: posts by one account per UTC day. |
| `limits/chatMaxLen` | Lobby: longest message. |
| `limits/chatMinAgeMs` | Lobby: how long ago the account must have claimed its username; 0 switches this off. |
| `limits/lobbyGapMs` | Lobby: shortest time between two posts by anyone. |
| `limits/lobbySoftDay` | Lobby: posts by everyone per UTC day before slow mode starts. |
| `limits/lobbySlowGapMs` | Lobby: shortest time between two posts by anyone in slow mode. |
| `limits/mchatMs` | In-match: shortest time between two messages by one player. |
| `limits/mchatDay` | In-match: messages by one player per UTC day. |
| `limits/mchatMaxLen` | In-match: longest typed message. |
| `limits/mchatOpenMs` | In-match: how long after `meta.at` a match's chat stays open. |
| `limits/dmMs` | DMs: shortest time between two messages by one account, to anyone. |
| `limits/dmDay` | DMs: messages by one account per UTC day, to everyone together. |
| `limits/dmMaxLen` | DMs: longest message. |
| `limits/dmnMs` | New chats with players who aren't friends: shortest time between two. |
| `limits/dmnDay` | New chats with players who aren't friends, per account and UTC day. |
| `limits/frMs` | Friend requests: shortest time between two. |
| `limits/frDay` | Friend requests per UTC day. |
| `limits/repMs` | Reports: shortest time between two. |
| `limits/repDay` | Reports per UTC day. |
| `limits/blkMs` | Blocks: shortest time between two. |
| `limits/blkDay` | Blocks per UTC day. |
| `limits/dispMs` | Casual dispute records: shortest time between two (CONTRACT, `disputeRecordUpdate`). |
| `limits/dispDay` | Casual dispute records per UTC day. |
| `limits/chalMs` | Challenges to friends: shortest time between two (CONTRACT, `challengeUpdate`). |
| `limits/chalDay` | Challenges to friends per UTC day. |
| `limits/chalAgainMs` | Challenges to friends: shortest time between two to the same friend. |
<!-- social-config:end -->

<!-- social-vocab:begin -->
| Vocabulary | Values |
|---|---|
| `RATE_KINDS` | `chat`, `mchat`, `dm`, `dmn`, `fr`, `rep`, `blk`, `disp`, `chal` |
| `EMOTES` | `gg`, `gl`, `hf`, `wp`, `hi`, `ty`, `sorry`, `oops`, `nice`, `wow`, `hmm`, `ouch` |
| `REPORT_KINDS` | `lobby`, `dm`, `mchat`, `name`, `player` |
| `REPORT_WHYS` | `spam`, `abuse`, `cheat`, `name`, `other` |
| `REPORT_RESULTS` | `acted`, `dismissed` |
| `MOD_ACTS` | `mute`, `unmute`, `del`, `ruling`, `review`, `dz`, `rban`, `flag`, `news`, `prem` |
<!-- social-vocab:end -->

## 4. Data layout and who writes what

Every write needs `auth != null`. Every `at` is written with `serverTimestamp()` and must equal `now`. Every object has exactly the fields listed. Whatever is not listed here is denied, deletes included.

**Checks sit on the row.** A *row* is one object of the table below as it will be after the update, for example the whole of `chat/g/m/{slot}`. A client can write a row field by field, and a field's own `.validate` runs only when that field is written: a check that sits on `by` alone never sees a write that leaves `by` out and so keeps the old author (CONTRACT §1). Therefore:

- **In any row that can be overwritten, identity, time and permission are checked on the row, never only on a field.** The row's own `.write` and `.validate` run for every write at or below it. Overwritable rows are the heads and slots of the rings, rate rows, blocks, preferences, mutes, ranked bans and premium. The others are created once, so all their fields are new.
- **Every row requires its fields on the row** (`newData.hasChildren([...])` with all fields that have no `?`). Without that a row takes a bare value in place of the object, such as a 5,000-character string, and single fields could be deleted, for example the `d` of a rate row to start its count again.
- A part with its own write rule (`mod/reports/{id}/done`) is refused by name in the rule of the row around it, because a parent's `.write` covers everything below it.
- Conditions below that name a field (`by === auth.uid`) mean that field of the finished row.
- No node takes a priority (CONTRACT §1, fact 16).
- Clients write whole rows. The builders of §5 do, and nothing here needs a write to a single field.

<!-- social-paths:begin -->
| Path | Builder | Value | Writers (summary) | Readers |
|---|---|---|---|---|
| `rate/{uid}` | `ratesPath(uid)` | all kinds | (container) | the owner |
| `rate/{uid}/{kind}` | `ratePath(uid, kind)` | `{at, d, n, x?}` | the owner | the owner |
| `chat/g/h` | `lobbyHeadPath()` | `{s, at, d, dn}` | a poster, with its message | anyone signed in |
| `chat/g/m` | `lobbyMessagesPath()` | the ring | (container) | anyone signed in, by query, while `flags/chatRead` allows it |
| `chat/g/m/{slot}` | `lobbyMessagePath(s)` | `{s, by, n, t, at, st?}` | a poster; staff delete it, with a log entry | (as `chat/g/m`) |
| `mchat/{mid}` | `mchatPath(mid)` | `{h, m}` | (container) | the two players |
| `mchat/{mid}/h` | `mchatHeadPath(mid)` | `{s, by, at}` | a player of the match, with its message | the two players |
| `mchat/{mid}/m` | `mchatMessagesPath(mid)` | the ring | (container) | the two players |
| `mchat/{mid}/m/{slot}` | `mchatMessagePath(mid, s)` | `{s, by, t, at}` | a player of the match | the two players |
| `dm/{lo}/{hi}` | `dmPath(u, v)` | `{h, m}` | (container) | (nobody) |
| `dm/{lo}/{hi}/h` | `dmHeadPath(u, v)` | `{s, by, at}` | one of the two, with its message | the two |
| `dm/{lo}/{hi}/m` | `dmMessagesPath(u, v)` | the ring | (container) | the two, by query |
| `dm/{lo}/{hi}/m/{slot}` | `dmMessagePath(u, v, s)` | `{s, by, t, at}` | one of the two, friends or not (§4.5) | (as `dm/{lo}/{hi}/m`) |
| `dml/{uid}` | `dmListPath(uid)` | the player's chats with players who aren't friends | (container) | the owner, by query |
| `dml/{uid}/{other}` | `dmListRowPath(uid, other)` | `{s, by, n, at}` | the writer of a message between the two, both rows at once | the owner |
| `friends/{uid}` | `friendsPath(uid)` | all friends | (container) | the owner |
| `friends/{uid}/{friend}` | `friendPath(uid, friend)` | `{at}` | whoever accepts the request, both directions at once; either side deletes both | the owner |
| `freq/{to}` | `requestsPath(to)` | incoming requests | (container) | the recipient, by query |
| `freq/{to}/{from}` | `requestPath(to, from)` | `{at, n}` | the sender; either side deletes it | the sender and the recipient |
| `blocks/{uid}` | `blocksPath(uid)` | all blocks | (container) | the owner |
| `blocks/{uid}/{blocked}` | `blockPath(uid, blocked)` | `{at}` | the owner, guests too | the owner |
| `prefs/{uid}` | `prefsPath(uid)` | `{frOff, onlyFriends}` | the owner | the owner |
| `mod/s` | `MUTES_ROOT` | all mutes | (container) | staff |
| `mod/s/{uid}` | `mutePath(uid)` | `{mu, why, at, log}` | staff, with a log entry | the muted player; staff |
| `mod/rb` | `RANKED_BANS_ROOT` | all ranked bans | (container) | staff |
| `mod/rb/{uid}` | `rankedBanPath(uid)` | `{until, why, at, log}` | an admin, with a log entry | the banned player; staff |
| `mod/reports` | `REPORTS_ROOT` | all reports | (container) | staff, by query |
| `mod/reports/{id}` | `reportPath(id)` | `{by, k, tgt, why, note?, at, done?}` and the evidence of its kind (§4.9) | the reporter, once | (as `mod/reports`) |
| `mod/reports/{id}/done` | `reportDonePath(id)` | `{by, r, at}` | staff, once | (as `mod/reports`) |
| `mod/log` | `MODLOG_ROOT` | all entries | (container) | staff, by query |
| `mod/log/{id}` | `modLogPath(id)` | `{by, act, tgt, at}` and the fields of its act (§4.10) | staff, once | (as `mod/log`) |
| `admins/{uid}` | `adminPath(uid)` | `true` | no client, ever | its owner |
| `mods` | `MODS_ROOT` | all mods | no client, ever | admins |
| `mods/{uid}` | `modPath(uid)` | `true` | no client, ever | its owner; admins |
| `premium` | `PREMIUM_ROOT` | all memberships | (container) | admins |
| `premium/{uid}` | `premiumPath(uid)` | `{until, by, why, at, log}` | an admin, with a log entry | its owner; admins |
<!-- social-paths:end -->

The path builders throw on a malformed uid, match id, report id, log id, rate kind or message number, so bad data can never address another node. The `…MessagePath` builders take the message number and compute the slot; their last, optional argument is the ring sizes (`RINGS` when left out).

The top of each area is a constant: `RATE_ROOT` = `rate`, `LOBBY_CHAT_ROOT` = `chat/g`, `MCHAT_ROOT` = `mchat`, `DM_ROOT` = `dm`, `DM_LIST_ROOT` = `dml`, `FRIENDS_ROOT` = `friends`, `FREQ_ROOT` = `freq`, `BLOCKS_ROOT` = `blocks`, `PREFS_ROOT` = `prefs`, `MUTES_ROOT` = `mod/s`, `RANKED_BANS_ROOT` = `mod/rb`, `REPORTS_ROOT` = `mod/reports`, `MODLOG_ROOT` = `mod/log`, `ADMINS_ROOT` = `admins`, `MODS_ROOT` = `mods`, `PREMIUM_ROOT` = `premium`.

### 4.1 `rate/{uid}/{kind}`: rate stamps

`{at: number, d: number, n: number, x?: string}`: the player's last act of one kind, that act's UTC day, how many there were on that day, and the act's one target.

- **Write:** `auth.uid === $uid`; `$kind` is one of `RATE_KINDS`; never deleted; `at === now`; `d` is today; `n === data.n + 1` when `data.d` is today, otherwise `n === 1`; `n <= limits/{kind}Day`; when a row exists, `now - data.at >= limits/{kind}Ms`; `x` is absent or a string of at most `RATE_TARGET_MAX_LEN` characters. All of this on the row (§4), except the type and length of `x`: a stamp that leaves `x` out keeps the old target, which fits only an act on that same target. Both limits must be numbers in `/config`; if one is missing, the kind is closed.
- **Read:** the owner, the whole of `rate/{uid}`. It also holds `q` and `cup`, both `{at}`: the stamps of the casual queue's joins (CONTRACT §4.2) and of the sign-ups for the Saturday Cup (CONTRACT §4.17), which are no kinds. No kind may have one of these names.
- The rate rule does not ask for the act itself. A stamp alone only uses up its owner's allowance. The acts ask for the stamp (**stamped**, §1), and one update can hold only one row per kind, so one stamp always covers one act for one target. The exception is `chal`: NR `chal/{uid}/at === now`, so its stamp goes with a challenge only. The pause for the same friend goes by the last stamp's `x` (CONTRACT §4.20), and a stamp alone would wipe that out.
- `rateStamp(prev, day, ts, x)` builds the row from the stored one. The update builders of §5 call it.

<!-- social-kinds:begin -->
| Kind | `x` | Stamped by |
|---|---|---|
| `chat` | none | a lobby post |
| `mchat` | the match id | an in-match message |
| `dm` | the partner's uid | a DM |
| `dmn` | the partner's uid | the first message of a new chat with a player who isn't a friend |
| `fr` | the recipient's uid | a friend request |
| `rep` | the report's id | a report |
| `blk` | the blocked uid | a block (lifting one needs no stamp) |
| `disp` | the match id | the record of a casual dispute (CONTRACT) |
| `chal` | the friend's uid | a challenge to a friend (CONTRACT §4.20) |
<!-- social-kinds:end -->

### 4.2 Rings: how every chat is stored

The lobby, every match and every pair of players who write to each other has its own ring: a head `<base>/h`, which holds the number `s` of the newest message, and `size` slots below `<base>/m`. Message `s` sits in slot `'k' + (s % size)`.

| Row | Conditions, all on the row |
|---|---|
| Head | `newData` exists; `s` is a number; `s === data.s + 1`, or `1` while there is no head (the lobby's head must exist first, §4.3); NR `<base>/m/{the slot of s}/s === s`; `at === now`; `by === auth.uid` where the head has a `by` |
| Slot | `newData` exists; `s` is a number; `$slot === 'k' + (s % size)`; `s ===` NR `<base>/h/s`; `s ===` root `<base>/h/s + 1`, or `1` while there is no head; `by === auth.uid`; `at === now`; and the chat's own conditions below |

What follows:

- **Head and message are one write.** Neither is accepted without the other, so the numbers run 1, 2, 3, … without gaps.
- **Writers race for a number, and one wins.** The other update is refused whole; its client reads the head again and retries (§6.2).
- **Only the message `size` numbers later overwrites a message.** Nobody can rewrite the newest message, write ahead, or keep an old one alive.
- **An old author, name, time or badge can't be kept.** Overwriting a slot does not clear it: a hostile client can write it field by field and leave fields out. The rules check author, name, time, badge and permission on the finished row, so such a write is refused unless those are the new writer's own. Old text can stay, but only under its new writer's own name.
- **Order is `s`, only `s`.** `at` never runs backwards along it. Slot keys are not in order (`k10` sorts before `k9`), so use `orderByChild('s')`, or `ringMessages()` on slots read with `val()`.
- **A jump in the numbers a reader sees** is a message that staff deleted, or messages that were overwritten while it was away.

### 4.3 `chat/g`: the lobby

**Head** `chat/g/h` = `{s, at, d, dn}`: the number, time and UTC day of the newest post, and how many posts everyone made on that day.

- **Seed:** the owner writes `LOBBY_HEAD_SEED` (`{s: 0, at: 0, d: 0, dn: 0}`) once, from the console or the command line. Until then the lobby is closed for posting. **Never reset it:** deletion log ids are `g{s}`, and log entries are never deleted, so a number must never come back. To empty the lobby, delete `chat/g/m` alone.
- **Write:** the ring's head conditions; `data` exists; `d` is today; `dn === data.dn + 1` when `data.d` is today, otherwise `1`; and `now - data.at` is at least `limits/lobbyGapMs`, or `limits/lobbySlowGapMs` in slow mode. The head's `at === now` carries the gap: a post that kept the old time would let the next one follow at once.
- **Slow mode:** the day already has `limits/lobbySoftDay` posts, that is `data.d` is today and `data.dn >= limits/lobbySoftDay`. It ends by itself at 00:00 UTC. `isSlowMode(head, day, softDay)` computes the same. With it a day holds at most `lobbySoftDay` posts plus one per slow gap.
- **Read:** anyone signed in, also while `flags/chatRead` is `none`: the head gives away only counts and times.

**Message** `chat/g/m/{slot}` = `{s, by, n, t, at, st?}`: number, author, the author's username, text, time, and the staff badge.

- **Post:** the ring's slot conditions; a poster; not muted; `flags/chat === true`; stamped (`chat`); on the row, `n ===` root `profiles/{auth.uid}/n`, so a post needs a claimed username, and no `st` unless the writer is staff (then `true`); `t` is text (`chatMaxLen`); and `limits/chatMinAgeMs` is `0`, or `now -` root `profiles/{auth.uid}/at` is at least that.
- **Delete:** staff, for any existing message, with NR `mod/log/g{data.s}/by === auth.uid`. The entry's own rule (§4.10) checks that it describes this message and that the slot is empty afterwards. Nobody edits a message.
- **Read:** anyone signed in, only as `orderByChild('s').limitToLast(n)` with `n <= LOBBY_WINDOW_MAX`, with or without `endAt`, while `flags/chatRead` is `all`, or is `accounts` and the reader is an account. No rule grants the whole ring or a single slot, not even to staff. `.indexOn: ["s"]`. Changing the switch also cuts listeners that are already running (§6.3).

### 4.4 `mchat/{mid}`: in-match chat

Head `{s, by, at}` and messages `{s, by, t, at}`, outside `matches/{mid}` so that a rejoin never downloads it. **Other** is the player of the match who is not the writer.

- **Write:** the ring conditions; `$mid` has the match-id format; the writer is root `matches/{mid}/meta/a` or `b`; `now - meta.at < limits/mchatOpenMs` (`meta.at` never changes, so this covers the handshake, the game and the result screen, whatever happens to presence or `active`); root `blocks/{other}/{auth.uid}` does not exist; stamped (`mchat`, the match id).
- **`t`** is an emote (`EMOTE_RE`), or it is text (`mchatMaxLen`) by a poster who is not muted and has premium (§4.12: root `premium/{auth.uid}/until` is a number `> now`, the macro `PREMIUM`). The whole of this check is on the row: on the field alone, a guest could leave `t` out and "type" the old message of the slot. So guests, unverified accounts, muted players and players without premium have the emotes and nothing else. Only the writer needs premium: the other player reads the words, and answers with emotes unless it has premium too.
- **Delete:** nobody. The owner's prune command deletes `mchat/{mid}` together with its match.
- **Read:** the two players, the whole node (at most `MCHAT_RING` messages). Staff can't read it.

### 4.5 `dm/{lo}/{hi}`: direct messages

One thread per pair of players, with head `{s, by, at}` and messages `{s, by, t, at}`. `lo` and `hi` are the two uids in the order of `dmPair()`. Friends write to each other; so do players who aren't friends, unless one of them has switched it off.

- **Write:** the ring conditions; `auth.uid` is `$lo` or `$hi`; `$lo < $hi`, so a pair has exactly one thread; a poster; not muted; `flags/dm === true`; no block in either direction (root `blocks/{lo}/{hi}` and `blocks/{hi}/{lo}` are missing); `t` is text (`dmMaxLen`); stamped (`dm`, the other uid); and one of these:
  - **Friends:** root `friends/{lo}/{hi}` and root `friends/{hi}/{lo}` both exist.
  - **Not friends:** neither has switched messages to friends only (root `prefs/{lo}/onlyFriends` and `prefs/{hi}/onlyFriends` are not `true`), and the same update writes both rows of the list below, NR `dml/{lo}/{hi}/s` and `dml/{hi}/{lo}/s` equal to `s`.
- **Delete:** nobody, not even the author. So a reported DM can always be compared with the stored one.
- **Read:** the head by the two; the messages by the two, only as `orderByChild('s').limitToLast(n)` with `n <= DM_WINDOW_MAX`, with or without `endAt`. `.indexOn: ["s"]`. Staff can't read it; they see only what one of the two quotes in a report.
- When a friendship ends, the two may go on writing as players who aren't friends. If one of them has switched to friends only, or blocks the other, writing stops at once and the thread stays readable by both. If the two become friends again, it goes on where it stopped.

**The list** `dml/{u}/{o}` = `{s, by, n, at}`: `u`'s chat with `o`, a player who isn't `u`'s friend, as of its newest message, with `o`'s username as `n`. Friends' threads are not in it: clients go through `friends/{uid}` for those.

- **Write:** with every message between two players who aren't friends, by its writer, both rows: `auth.uid` is `$u` or `$o`; `$u !== $o`, both uids; on the row, `s` is NR `dm/{lo}/{hi}/h/s` of the two, whose NR `by` is `auth.uid` and whose `at` is `now`; the other row, NR `dml/{o}/{u}/s`, is the same `s`; `by === auth.uid`; `at === now`; `n ===` root `profiles/{o}/n`, so both players need a username.
- **A new chat:** the writer's own row (`auth.uid === $u`) does not exist yet: stamped (`dmn`, the other uid). So a player starts at most `limits/dmnDay` new chats a day. An answer is no new chat: the first message already wrote the answerer's row.
- **Delete:** nobody. **Read:** the owner, `dml/{u}` only as `orderByChild('at').limitToLast(n)` with `n <= DM_LIST_QUERY_MAX` (`.indexOn: ["at"]`); one row by its owner.

### 4.6 `friends/{u}/{f}` and `freq/{to}/{from}`: friends and requests

**Request** `freq/{to}/{from}` = `{at, n}`, with the sender's username as `n`.

- **Create:** no request exists yet; `auth.uid === $from`; `$to` is another uid; a poster; root `profiles/{to}/n` is a string (the recipient is an account with a username); root `prefs/{to}/frOff !== true`; no block in either direction (root `blocks/{to}/{from}` and `blocks/{from}/{to}` are missing); not already friends (root `friends/{from}/{to}` is missing); `n ===` root `profiles/{auth.uid}/n`; stamped (`fr`, the recipient).
- **Delete:** either side, at any time, also when there is nothing to delete. The recipient declines, the sender cancels. Never edited.
- **Read:** the recipient, `freq/{to}` only as `orderByChild('at').limitToLast(n)` with `n <= FREQ_QUERY_MAX` (`.indexOn: ["at"]`); one request by its two ends.

**Friend** `friends/{u}/{f}` = `{at}`, always in both directions.

- **Create (accepting):** `data` does not exist; a poster; the writer is the recipient of a request from the other one, on root: `auth.uid === $u` and `freq/{u}/{f}` exists, or `auth.uid === $f` and `freq/{f}/{u}` exists; NR has the other direction too; and NR has no request left between the two, in either direction. So one request gives consent once: after an unfriend it can't be used again.
- **Delete:** either of the two, only if NR has neither direction left. Also allowed when there is nothing to delete.
- **Read:** the owner, the whole of `friends/{u}`.

### 4.7 `blocks/{u}/{b}` and `prefs/{u}`

**Block** = `{at}`.

- **Write:** `auth.uid === $u`, guests included; `$b` is another uid; stamped (`blk`, the blocked uid). **Delete:** the owner, without a stamp. **Read:** the owner, the whole of `blocks/{u}`.
- **What a block does in the rules:** it refuses friend requests and DMs in both directions (§4.5, §4.6), the blocked player's in-match messages to the blocker (§4.4), and pairing the two in casual and ranked (CONTRACT, `matches/{mid}/meta`). `blockUpdate()` also ends the friendship.
- **What it doesn't do:** the lobby is shared, so the blocker's own client hides the blocked player's posts. The rules don't force the unfriending either; a client that leaves it out keeps its own friend.

**Preferences** = `{frOff: boolean, onlyFriends: boolean}`, both required on the row: `frOff` `true` means nobody may send this player friend requests; `onlyFriends` `true` means that only friends write to this player, and that it writes only to friends, because the others could not answer (§4.5). The profile calls it "Only friends can write to me". Written, deleted and read by the owner only, guests included, without a stamp; a missing row means both `false`. `prefsUpdate()` writes both at once, so pass the one that stays as it is.

### 4.8 `mod/s/{uid}` and `mod/rb/{uid}`: mutes and ranked bans

A mute is `{mu, why, at, log}`, a ranked ban `{until, why, at, log}`: the end, the reason, and the id of the log entry of the act that wrote it. Each player has at most one of each, and a new act replaces the old one. It is over once its end is at or before `now`; nothing deletes it.

- **Write:** `newData` exists; `$uid` has the uid format and is not the writer; the end is a number `>= now`; `why` is a string of at most `NOTE_MAX_LEN` characters; `log` is a push id that does not begin with `g`, and no entry has it on root; NR `mod/log/{log}` has `by === auth.uid`, `tgt === $uid`, the same end, the same `why`, and the act of the table below.
- **Who:** staff mute. Nobody mutes an admin (`admins/{uid} === true`), and only an admin mutes a mod (`mods/{uid} === true`). Only an admin bans from ranked; that can be any other player, staff included.
- **Lifting early** is the same write with the end `=== now`: `unmuteUpdate()` and `unrbanUpdate()` write `serverTimestamp()` there, in both places.

| Node | The end is after `now` | The end equals `now` |
|---|---|---|
| `mod/s/{uid}` | act `mute` | act `unmute` |
| `mod/rb/{uid}` | act `rban` | act `rban` |

- **Effect of a mute:** lobby posts, DMs and typed in-match messages are refused from the next write on. Emotes, friend requests, reports and blocks still work, and a muted mod can still moderate. **Effect of a ranked ban:** CONTRACT (ranked queue, pairing, leaderboard).
- **Read:** the player reads its own (end and reason, never who did it: that is only in the log); staff read all of `mod/s` and `mod/rb`. `.indexOn: ["mu"]` and `["until"]`, so that a list of the running ones skips the old ones.
- **From the console** (OPERATIONS) a row can come with nothing but its end. It counts like any other, because every rule that asks for a mute or a ban reads only the end. So a page says it without a reason, and staff can lift it.

### 4.9 `mod/reports/{id}`: reports

`{by, k, tgt, why, note?, at, done?}` plus the evidence of its kind. `tgt` is the reported player; `why` is one of `REPORT_WHYS`; `note` is the reporter's own words, at most `NOTE_MAX_LEN` characters, and nothing checks it.

<!-- social-reports:begin -->
| Kind | Evidence fields | Who may file it | What the rules compare it with (on root) |
|---|---|---|---|
| `lobby` | `slot`, `s`, `q` | a poster | `chat/g/m/{slot}` has this `s`, `by === tgt` and `t === q` |
| `dm` | `lo`, `hi`, `slot`, `s`, `q` | a poster | `lo` and `hi` are the reporter and `tgt`; `dm/{lo}/{hi}/m/{slot}` has this `s`, `by === tgt` and `t === q` |
| `mchat` | `mid`, `slot`, `s`, `q` | a player of the match, guests too | the reporter and `tgt` are the match's two players; `mchat/{mid}/m/{slot}` has this `s`, `by === tgt` and `t === q` |
| `name` | `q` | a poster | `profiles/{tgt}/n === q` |
| `player` | `mid` | a player of the match, guests too | the reporter and `tgt` are the match's two players |
<!-- social-reports:end -->

- **Create:** `data` does not exist; `$id` is a push id; `by === auth.uid`; `tgt` is another uid; the evidence holds; stamped (`rep`, the report's id). Every id and slot is checked for its format before it becomes part of a path.
- **Only the fields of its kind** (`REPORT_FIELDS`): an evidence field that the kind does not list is refused, and so is `done`. Otherwise a `player` report could carry a quote that nobody checked.
- **The evidence is checked in `.write`, and `at === now` on the `at` child.** A parent's `.validate` runs again when `done` is written (CONTRACT §1, fact 9), and by then the message may have been overwritten.
- **`done`** = `{by, r, at}`, `r` one of `REPORT_RESULTS`: written once, by staff, on an existing report. It is not in the log; the report itself says who closed it. Nothing else about a report changes, and no client deletes one.
- **Read:** staff, only as `orderByChild('at').limitToLast(n)` with `n <= REPORTS_QUERY_MAX`, with or without `endAt`. `.indexOn: ["at"]`.
- A report never sanctions anyone by itself.

### 4.10 `mod/log/{id}`: the moderation log

`{by, act, tgt, at}` plus the fields of its act, exactly. Staff create entries; no client edits or deletes one.

<!-- social-acts:begin -->
| Act | Who | `tgt` | Its fields | Written together with (NR) |
|---|---|---|---|---|
| `mute` | staff | the player's uid | `mu`, `why` | `mod/s/{tgt}` with this entry's id as `log`, and the same `mu` and `why` |
| `unmute` | staff | the player's uid | `mu`, `why` | `mod/s/{tgt}`, as for `mute`; `mu === now` |
| `del` | staff | the author's uid | `s`, `slot`, `q` | `chat/g/m/{slot}` gone; on root it held this `s`, `by === tgt` and `t === q` |
| `ruling` | admin | the match id | `w` | `matches/{tgt}/result/ruling` with this id as `log`, and the same `w` |
| `review` | admin | the dispute record's key, `{mid}_{uid}` | none | `mod/disputes/{tgt}/rv` with this id as `log` |
| `dz` | admin | the player's uid | `n` | `rk/dz/{tgt}` with this id as `log`, and the same `n` |
| `rban` | admin | the player's uid | `until`, `why` | `mod/rb/{tgt}` with this id as `log`, and the same `until` and `why` |
| `flag` | admin | the switch's name | `v` | `config/flags/{tgt} === v` |
| `news` | admin | the slot, one of `NEWS_SLOTS` (CONTRACT) | `t`, `end` | `config/news/{tgt}` with this id as `log`, and the same `t` and `end` |
| `prem` | admin | the player's uid | `until`, `why` | `premium/{tgt}` with this id as `log`, and the same `until` and `why` |
<!-- social-acts:end -->

- **Create:** `data` does not exist; `by === auth.uid`; `at === now`; `act` is one of `MOD_ACTS` and the writer may write it; `tgt` has the format of its column (checked before it becomes part of a path); the entry has every field of its act and no other (`MOD_ACT_FIELDS`); the last column holds.
- **Ids:** `del` uses `$id === 'g' + s`, and `slot === 'k' + (s % LOBBY_RING)`. Every other act uses a push id that does not begin with `g`, so nobody can take the id of a later deletion.
- **The link goes both ways.** The acts' own rules demand a fresh entry, and the entry demands the act, so the log holds every act and nothing that did not happen. `flag` is the exception. A switch is a single value with no room for an entry's id, so the rules only check that the entry names the value the switch then has. They can't demand an entry for every flip, and they can't tell a flip from a repeat. `configFlagUpdate()` of `contract.ts` always writes both.
- `mute`, `unmute`, `del`, `rban` and `prem` are written by the builders below; `ruling`, `review`, `dz`, `flag` and `news` by those of `contract.ts`.
- **Read:** staff, only as `orderByChild('at').limitToLast(n)` with `n <= MODLOG_QUERY_MAX`, with or without `endAt`. `.indexOn: ["at"]`.

### 4.11 `admins/{uid}`, `mods/{uid}` and the switches

`admins/{uid}` and `mods/{uid}` are `true`. There is no write rule anywhere below them, so only the console or the command line can appoint staff; a generator test checks that. Everyone reads their own entry; admins read all of `mods`. Rules compare with `=== true`, so a `false` entry means nothing.

The switches `flags/{ranked, chat, dm, chatRead}` belong to `/config` (CONTRACT). An admin flips them with `configFlagUpdate()`. `flags/chatRead` is a hard stop: changing it cuts running listeners at once, so closing the lobby chat needs no rules deploy (§10, B4). `flags/chat` closes posting in the lobby only. For the rest the owner has a lever in the console: a kind's `…Day` limit at 0 closes it, for example `limits/mchatDay` for in-match chat (emotes included) or `limits/frDay` for friend requests.

### 4.12 `premium/{uid}`: premium membership

`{until, by, why, at, log}`: until when, the admin who gave it or ended it, why, since when, and the id of the log entry of the act that wrote it. A player has at most one, and a new act replaces the old one. It is over once `until` is at or before `now`; nothing deletes it. With it a player writes text to its opponent in a match (§4.4); nothing else needs it, and the emotes are everyone's.

- **Write:** an admin, for any player, itself included; `newData` exists; `until` is a number `>= now`; `by === auth.uid` and `at === now`, both asked on the row, so a write that leaves one out can't keep an old one; `why` is a string of at most `NOTE_MAX_LEN` characters; `log` is a push id that does not begin with `g`, and no entry has it on root; NR `mod/log/{log}` has `by === auth.uid`, act `prem`, `tgt === $uid`, the same `until` and the same `why`.
- **Ending early** is the same write with `until === now`: `endPremiumUpdate()` writes `serverTimestamp()` there, in both places. The act is `prem` either way. The builders ask for a reason both times, since the log keeps it.
- **Read:** its owner (it shows the crown on the player's own profile, and the lobby's Premium tab says until when); admins read all of `premium`, `.indexOn: ["until"]`, so that a list of the running ones skips the old ones. Mods can't.
- **From the console** a row can come with nothing but its end. It counts like any other, because the rules read only the end.
- Players can't buy premium yet: admins give it in the staff screen's Premium tab.

## 5. Updates

Each builder returns one map for **one** `update(ref(db), map)`. `ts` is `serverTimestamp()`; `rings` is `RINGS` unless the rules were built with other sizes. In the paths, `{by}` is the writer (`auth.uid`) and `{slot}` is computed from the message number.

<!-- social-updates:begin -->
| Builder | Writes | Deletes |
|---|---|---|
| `lobbyPostUpdate(p, ts, rings)` | `chat/g/h`, `chat/g/m/{slot}`, `rate/{by}/chat` | none |
| `mchatUpdate(p, ts, rings)` | `mchat/{mid}/h`, `mchat/{mid}/m/{slot}`, `rate/{by}/mchat` | none |
| `dmUpdate(p, ts, rings)` | `dm/{lo}/{hi}/h`, `dm/{lo}/{hi}/m/{slot}`, `rate/{by}/dm` | none |
| `dmListedUpdate(p, ts, rings)` | `dm/{lo}/{hi}/h`, `dm/{lo}/{hi}/m/{slot}`, `rate/{by}/dm`, `dml/{by}/{to}`, `dml/{to}/{by}` | none |
| `dmFirstUpdate(p, ts, rings)` | `dm/{lo}/{hi}/h`, `dm/{lo}/{hi}/m/{slot}`, `rate/{by}/dm`, `dml/{by}/{to}`, `dml/{to}/{by}`, `rate/{by}/dmn` | none |
| `requestUpdate(p, ts)` | `freq/{to}/{by}`, `rate/{by}/fr` | none |
| `acceptUpdate(by, from, ts)` | `friends/{by}/{from}`, `friends/{from}/{by}` | `freq/{by}/{from}`, `freq/{from}/{by}` |
| `declineUpdate(by, from)` | none | `freq/{by}/{from}` |
| `cancelUpdate(by, to)` | none | `freq/{to}/{by}` |
| `removeUpdate(by, friend)` | none | `friends/{by}/{friend}`, `friends/{friend}/{by}` |
| `blockUpdate(p, ts)` | `blocks/{by}/{uid}`, `rate/{by}/blk` | `friends/{by}/{uid}`, `friends/{uid}/{by}`, `freq/{by}/{uid}`, `freq/{uid}/{by}` |
| `unblockUpdate(by, uid)` | none | `blocks/{by}/{uid}` |
| `prefsUpdate(by, frOff, onlyFriends)` | `prefs/{by}` | none |
| `reportUpdate(p, ts, rings)` | `mod/reports/{id}`, `rate/{by}/rep` | none |
| `reportDoneUpdate(id, by, r, ts)` | `mod/reports/{id}/done` | none |
| `muteUpdate(p, ts)` | `mod/s/{uid}`, `mod/log/{log}` | none |
| `unmuteUpdate(p, ts)` | `mod/s/{uid}`, `mod/log/{log}` | none |
| `rbanUpdate(p, ts)` | `mod/rb/{uid}`, `mod/log/{log}` | none |
| `unrbanUpdate(p, ts)` | `mod/rb/{uid}`, `mod/log/{log}` | none |
| `premiumUpdate(p, ts)` | `premium/{uid}`, `mod/log/{log}` | none |
| `endPremiumUpdate(p, ts)` | `premium/{uid}`, `mod/log/{log}` | none |
| `deleteUpdate(p, ts, rings)` | `mod/log/g{s}` | `chat/g/m/{slot}` |
<!-- social-updates:end -->

- **They throw** on malformed ids, on the writer naming itself (premium excepted), on text and notes that the rules always refuse, and on two plain mistakes: a sanction or premium without a reason, and a length where its end time belongs. The limits in `/config` they can't know; check those first (§6.1).
- **What they need from you:** the rate-limited ones take `rates`, the whole `rate/{by}` node as last read, and pick their own kind from it; `day`, `utcDay(serverNow())`; and the messages take the head as just read (`null` for a match or a pair without messages; the lobby's must exist).
- **Which DM builder:** `dmUpdate()` between friends; between players who aren't friends `dmListedUpdate()` when the writer's own row `dml/{by}/{to}` exists, else `dmFirstUpdate()`. Those two also take both usernames, `n` (the writer's) and `toName`, exactly as in `profiles`.
- **A report's `q` is the stored text,** not what the screen shows after `displayText()` (§6.5): pass the message's own `s` and `t`. `deleteUpdate()` takes the message the same way. Neither checks the quote against `TEXT_RE`, so a message that a later, stricter rule would refuse can still be reported and deleted.
- Blocking and accepting delete nodes that may not exist. The rules allow that.

## 6. What every client does

### 6.1 Before a write

1. Write only while connected (`.info/connected`). The SDK keeps writes made offline and sends them later, when they are stale.
2. One message at a time. The next one needs the head and the rate row that the last one leaves. While an update is unanswered, listeners and `get()` show its local copy (CONTRACT §6.2), so read the head again only after it has settled.
3. Turn every U+202F in the text into a plain space, then check what you can: the text (`isMessageText(t, limit)`), the player's own mute, its own gap and daily count, and the lobby's gap (`isSlowMode`). If only a gap is missing, wait for the rest of it instead of failing.
4. Use `serverNow()`, never `Date.now()` alone.

### 6.2 After a refusal

A refusal (`PERMISSION_DENIED`) gives no reason. Read again what the write depends on, then decide:

| Read | If | Then |
|---|---|---|
| `mod/s/{me}` | `mu` is after `serverNow()` | Say "You're muted until …" with the reason. |
| `config/flags` | the switch is off | Say that the chat is closed. |
| `rate/{me}` | the day's count is used up | Say so, with the reset at 00:00 UTC in local time. |
| `rate/{me}` | the last act is younger than the gap | Wait for the rest, then retry. |
| the head | it moved, or its gap is not over | Wait if needed, then retry with the new head after 100–400 ms of jitter, at most 3 times. Then say "Chat is busy, try again". |
| `friends/{me}/{them}` and `prefs/{me}` | not friends, and the player's own `onlyFriends` is on (DMs) | Say that the player writes only to friends now, and where to change it. |
| `rate/{me}/dmn` | the day's new chats are used up (DMs) | Say so, as for the other kinds. |
| the head of the reported message's ring | `ringHolds(s, head.s, size)` is false | Say that it's too late to report this message. |
| none of these | | Say "Couldn't send". Don't guess: it can be a block, a player who takes no requests, or one who writes only to friends. |

Just after 00:00 UTC the client's day can lag behind the server's, and a write is refused with nothing wrong. The retry fixes it. Unit tests use a fake database that refuses the first attempt.

### 6.3 Reading the chats

- **Lobby:** `orderByChild('s').limitToLast(20)` on `lobbyMessagesPath()`, attached only while the lobby is open, the chat is on screen, the page is visible (detach after 60 s hidden) and the player was active in the last 10 minutes. Older messages: one `get()` with `endAt(oldest.s - 1)`.
- **In-match:** `mchatPath(mid)` holds at most `MCHAT_RING` messages; read it whole.
- **DMs:** listen to `dmHeadPath(me, friend)` for each friend, and to `dmListPath(me)` with `orderByChild('at').limitToLast(20)` for the chats with players who aren't friends; open a thread with `orderByChild('s').limitToLast(30)`. Unread means `h.by !== me && h.s > lastRead` (a list row has the same `s` and `by`), with `lastRead` kept in localStorage. Skip rows of friends and of blocked players. To know which builder to use (§5), read the own row `dmListRowPath(me, them)` once a thread is open.
- **Identify a message by `s`, never by its slot.** A deleted message arrives as `child_removed`, and an older one moves into the window. Where the window covers the whole ring (a match, or the test rings), an overwrite arrives as `child_changed` on the same slot.

**A listener can die without an error.** When its read permission goes away, the server stops it at once. On a plain path the error callback runs. On a query nothing happens, and the lobby's messages and all staff lists are queries (§10, B4). The dead listener looks alive, stays dead when the permission returns, also silences a second listener on the same query, and makes `get()` of that query answer from its old copy. What helps is to stop every listener of that query and start again, or a reconnect. So watch what the permission depends on:

| Listener | Watch | When it changes |
|---|---|---|
| lobby messages | `config/flags/chatRead` (everyone may read it) | Stop it. Start it again if this player may read; with `accounts`, look again after a guest has linked an account. Otherwise show that the chat is closed, not the old messages. |
| reports, the log, the lists of mutes and ranked bans | the player's own `adminPath(me)` and `modPath(me)` | Stop them. Start them again if the player is still staff. |
| all of them | the player signs in or out | Every listener must stop before it and start again after it. The app reloads the page then, which does both. A guest who creates an account keeps its uid and its listeners. |

Pass an error callback too: it runs when a listener starts without permission, and production may call it where the emulator doesn't. A player's other listeners can't lose their permission while the player stays the same: the end of a friendship, a block, a mute and the other switches cut none of them.

### 6.4 Friends and blocks

- If the other player has already asked you, accept instead of asking back. `acceptUpdate()` clears requests that crossed.
- Nothing lists the requests a player has sent. Each one can be read at `requestPath(to, me)`, so remember the recipients on the device to show and cancel them.
- Only a poster can accept. Show an unverified account why its Accept button is off.
- Hide requests older than `REQUEST_MAX_AGE_MS` and delete them with `declineUpdate()`.
- Hide lobby messages from players in `blocks/{me}`, and skip them as opponents before trying to pair.
- Friends' online status comes from the lobby's presence list or their single `presence/{friend}` rows. It is for display only.

### 6.5 Rendering

- Names and text go into text nodes, never into HTML. `displayText()` (`src/ui/sanitize.ts`) first strips control, bidi and zero-width characters, line and paragraph separators, and more than 2 combining marks in a row. If nothing is left, show "(empty)". Use `dir="auto"` and `unicode-bidi: isolate`.
- No links: a URL stays plain text.
- The staff badge comes only from `st`, which the rules check. Words like "[MOD]" in a message mean nothing.
- The lobby chat and every private thread say once, under their heading, "Staff never ask for your password" (`staffNotice()` in `src/ui/ChatPanel.ts`).
- `parseEmote(t)` gives an emote to draw from a fixed table, or `null` for text.
- In a report only the evidence fields were checked. Show `note` as the reporter's words.

### 6.6 What the input shows

| Player | Lobby | In-match | DMs and requests |
|---|---|---|---|
| guest | "Create an account to chat" | emotes | not offered |
| account without a username | "Choose a username to chat" | emotes, and text once a poster with premium | "Choose a username to chat" |
| email not verified | "Verify your email to chat" | emotes | "Verify your email to chat" |
| inbox refused | the account screen's message: this address can't be used, or another account uses it | emotes | the same |
| muted | "You're muted until … (reason)", or "permanently" from `SANCTION_FOREVER` on | emotes | muted for DMs; requests still work |
| a poster without premium | as any poster | emotes, and a lock: "Premium members can write to their opponent", with a Premium button | as any poster |

The rules see only the sign-in token. After the player has verified, refresh it as CONTRACT §4.11 says, and decide "verified" from the token's `email_verified` claim, not from `user.emailVerified`, which can be true while the token still says no (VERDICT-P1 B1).

### 6.7 Staff

- Read `adminPath(me)` and `modPath(me)` to decide what to show, and listen to them while a staff list is open (§6.3). The rules never rely on that reading. Nobody can look up whether another player is staff, except admins in `mods`, so explain a refused mute with "this player may be staff".
- Running mutes: `orderByChild('mu').startAt(serverNow())` on `MUTES_ROOT`. Ranked bans: the same with `until` on `RANKED_BANS_ROOT`. The game shows them above the board of the Top 100 tab, so to admins only, who alone can lift one. Premium: the same with `until` on `PREMIUM_ROOT`, in the Premium tab, where admins also give it by username.
- A message can be deleted or reported only while it is in its ring: `ringHolds(s, head.s, size)`. To find one lobby message, query `orderByChild('s').equalTo(s).limitToLast(1)`.
- A mute doesn't delete anything, and a deletion doesn't mute.
- Reports, the log and dispute records (CONTRACT §4.13) are read a page at a time: the newest with `orderByChild('at').limitToLast(n)`, where `n` is at most `REPORTS_QUERY_MAX`, `MODLOG_QUERY_MAX` or `DISPUTES_QUERY_MAX`, each older page with `endAt(at, key)` of the oldest row read, which comes again. `endAt(at - 1)` would skip the rows that share that `at`. Until a page comes back short, say how many rows a sentence speaks of, not what the whole list holds.

## 7. What this guarantees

**The rules guarantee:**

- In every chat, only posters write text, and in a match only posters with premium; the others have the emotes in their own matches. `by` is the real writer, and a lobby name is the writer's own unique username.
- Messages can't be edited, pinned, reordered or put under another player's name, and nobody can rewrite the newest one. Only staff delete, only in the lobby, and the log keeps the author and the text.
- A friendship needs a request from one side and the other side's acceptance, each time. A DM needs, at the moment it is written, a friendship or that neither player writes to friends only; between players who aren't friends it comes with both rows of their list, and a player starts at most `limits/dmnDay` such chats a day. A block stops requests and DMs in both directions, in-match messages to the blocker, and pairing.
- Every gap and daily count of §3 holds per account, whatever the client does. The lobby's gap and slow mode hold for everyone together.
- A report's quote is what the reported player really wrote, or the name it really has.
- Every mute, unmute, deletion, ruling, review, count edit, ranked ban and premium given or ended leaves an entry that no client can change, and none of those entries describes an act that did not happen. No client can make anyone staff, or give itself premium unless it is an admin. A mod can't sanction staff.
- The lobby can't grow past `LOBBY_RING` messages, a thread past `DM_RING`, or a match's chat past `MCHAT_RING`. A player's list of chats grows by at most `limits/dmnDay` rows a day.

**Who can read what:** lobby messages, anyone signed in (guests too) unless `flags/chatRead` says otherwise. DMs and in-match chat, the two players only, not staff. Friends, the list of chats, blocks, preferences and rate rows, their owner only. A mute, the muted player and staff; only staff see who wrote it. Premium, its owner and admins. Reports and the log, staff only; a reported player is never told, unless it is staff itself.

## 8. What it does not guarantee

- **One person can have several accounts.** An inbox costs little, and alias services make more of them. Mutes, bans and blocks hold for one uid, so a determined player can come back with another inbox.
- **Slow mode can be forced.** With the launch limits, about a dozen verified accounts can use up the day's `lobbySoftDay` posts in minutes and then take most of the one post a minute that is left until 00:00 UTC. Staff can mute them; the rules can't tell them from a busy day.
- **Text is visible until someone acts.** There is no filter. A deleted message disappears from honest screens; a modified client may have kept it.
- **Nothing expires by age.** A quiet lobby or thread keeps its old messages until new ones overwrite them. The rules give a friend request no age either: the 30 days of `REQUEST_MAX_AGE_MS` are the pages', and a modified page can accept an older request.
- **Evidence has a limit.** Once a message has been overwritten (`LOBBY_RING` posts later in the lobby, `DM_RING` in a thread, `MCHAT_RING` in a match) it can't be reported or deleted. The author can cause that by writing on: in a match, half a minute of emotes is enough. Report at once; a `player` report needs no quote. Screenshots prove nothing.
- **Reports can be many.** Each player can file up to `repDay` a day, guests too for matches they played, and the same match can be reported again. The Reports tab reads the newest `REPORTS_QUERY_MAX` and pages back by `at` with Load older. Until it has read to the end, its summary speaks only of the reports read ("0 open among the newest 100"), and an open report under many newer ones is seen only after loading.
- **A block can be guessed** from refused writes, and a declined request from its absence. The blocked player still sees the blocker's lobby posts and presence.
- **DMs are private, not secret.** They are not end-to-end encrypted: the owner of the Firebase project can read everything in the console.
- **Staff are trusted.** A mod can mute anyone who isn't staff, delete any lobby message, and read and close reports about itself. The log and the report show who did it, and an admin can undo a mute, but a deleted message doesn't come back. An admin's switch flips are logged by the honest client only (§4.10).
- **Reads can't be limited.** The rules bound each query, not how often it runs. A script can still burn the month's download quota (CONTRACT §10). `flags/chatRead` at `none` ends the lobby's part of that at once.
- **Online status can be faked,** and so can its absence.
- **Only the emulator was tested.** Production is checked in the launch smoke test (CONTRACT §12).

## 9. Changing this contract

- Code and document change together. The doc-sync test fails if a table between `social-…` markers drifts from `social-contract.ts`.
- `social-contract.ts` has no runtime imports, and none of its names is also a name of `contract.ts` (tested).
- A new rate kind needs `limits/{kind}Ms` and `limits/{kind}Day` in the `/config` seed. A new act needs its row in §4.10, its fields in `MOD_ACT_FIELDS` and a rule branch.
- An incompatible change of a path, shape or ring size follows CONTRACT §11: it bumps `PROTOCOL_VERSION`, which is what makes old pages ask for a reload.

## 10. Evidence and open points

Answers of the rules spike (VERDICT-P1, database emulator v4.11.2) that this contract rests on:

| Item | Answer | What it means here |
|---|---|---|
| A4 | **Yes.** `limitToLast` in a read rule works for every list of this area: `get()`, live listeners, child events and `endAt` paging. No limit, a larger limit, `limitToFirst` and any other order are refused. | Lists are read newest first with `limitToLast`, without negated sort keys. Every queried node needs its `.indexOn`: without it `get()` fails, and a live listener downloads the whole node. |
| A8 | **Yes.** `'k' + (s % size)` gives the right slot for every `s` and every ring size used here, and `'g' + s` stays plain digits, up to the largest safe integer. String `<` compares as in JavaScript. | Slot keys and deletion log ids as written. The head doesn't carry a slot index. The DM rule compares the two ids. |
| A10 | **Three parts yes, one no.** Yes: a delete lands only with its exact log entry, staff can close a report after its evidence was overwritten, and the newest message can't be changed. **No:** overwriting a slot does not clear it. Written field by field, it keeps every field left out. With the checks on the fields, as the plan had them, one player's text appeared under another's name in the lobby, in a match and in DMs, and a report that quoted it passed. | Identity, time and permission are checked on the row (§4). With that, every variant is refused. The plan's fallback (refusing an old badge) is not enough. |
| A12 | Two holes next to its question. **An object that requires no field takes a bare string of any length,** as the planned `prefs/{uid}` did. And a parent's `.write` covers a child that has its own. | Every row requires its fields, `prefs/{uid}` too, and `done` is refused when a report is filed (§4). |
| A13 | **The planned one-line regex and its fallback don't compile; a replacement works.** A rules regex has no `\s`. `\n`, `\x1f` and `\u0000` compile but mean plain letters, so `[^\u0000-\u001f]` refuses ordinary letters and lets line breaks through. `.length` counts UTF-16 units like JavaScript. | `TEXT_RE` is the replacement, character for character (§2). Controls never get in, so `limits/lobbySoftDay` keeps its planned value. |
| B1 | **Yes.** After `getIdToken(true)` the next write counts as verified, on the same connection. `reload()` alone changes only `user.emailVerified`. | The token's claim decides what the input shows (§6.6). |
| B4 | **A hard cut, but a silent one.** Changing `flags/chatRead` stops running listeners at once (`accounts` stops only guests), and they stay dead when the flag returns. No error arrives. A staff role that is taken away cuts the staff lists the same way, while listeners on a plain path do get the error (own check, 17 Dec). The server announces every cut, but it describes a query with two extra default fields (`sin`, `ein`), so the SDK (firebase 13.4.0) doesn't recognise its own query. | Clients watch the permission and restart their listeners themselves (§6.3). Whether production is as silent belongs in the launch smoke test. |

**The whole contract on the emulator (17 Dec, scratch runs).** Every builder of §5, and the log-writing builders of `contract.ts`, ran against rules that follow §4: the spike's stubs of all Phase 1 modules with the checks on the row, plus the demands that this document adds to the plan. All 641 checks came out as written here: 143 writes and reads accepted, 491 refused, 7 stored values compared. Among the refusals, every row of 23 kinds of update was tried as a bare value, with an extra field, without each of its required fields, with a client clock and under another writer. In a second run, 32 attempts to delete or edit part of a row (a head, a rate row, someone's message, a mute, a report, a log entry, half of a friendship) were all refused. What this document adds to the plan:

| Demand | Without it |
|---|---|
| Identity, time and permission are checked on the row (§4, found by the spike) | A player's words appear under another player's name, and a report quotes them as evidence. |
| Every row requires its fields (§4; the spike found it for `prefs/{uid}`) | A row takes a string of any length in place of the object. |
| Accepting uses up the requests between the two (§4.6) | A kept request renews a friendship later, without asking again. |
| A report carries no evidence field of another kind (§4.9) | A report can show staff a quote that nobody checked. |
| A log entry needs its act, with equal values and no other field (§4.10) | Staff can log a mute that never happened, or with another reason. |
| `$lo < $hi` in `dm/{lo}/{hi}` (§4.5) | A modified client can open a second thread that nobody reads. |

Together they cost about 8 KB of rules. The permanent tests are the rules agent's (`willow/test/rules/social-*.test.ts`).

## 11. Changelog

- **Thu 17 Dec 2026** (`social-contract` agent): first version, from the approved Phase 1 plan (§2.4, §3.2, §3.9, §4.2–4.3) and its social draft.
- **Fri 18 Dec 2026** (`fix-social`, after the review `social`): §6.5 the chats' staff notice; §6.7 reports and dispute records are read a page at a time, by `endAt(at, key)`; §8 the Reports tab pages back and says what it has read (S1), and a friend request has no age in the rules (S2).
- **Sat 19 Dec 2026**: §4.8 a mute or a ban from the console can be without a reason; §6.7 the log is read a page at a time too, and admins have a list of the ranked bans that run.
- **Sun 20 Dec 2026** (Phase 3, the lobby): players with an account and a verified email write to each other without being friends (§4.5): the list `dml/{uid}`, the rate kind `dmn` with `limits/dmnMs` and `limits/dmnDay`, the switch `onlyFriends` in `prefs` (§4.7), blocks in both directions for every DM, and the builders `dmListedUpdate()` and `dmFirstUpdate()` (§5, §6.2, §6.3, §7).
- **Sun 20 Dec 2026** (Phase 4, Part K): premium membership `premium/{uid}` (§4.12), a new top-level name, given and ended by admins with the log act `prem` (§4.10) and the builders `premiumUpdate()` and `endPremiumUpdate()` (§5); typed in-match text needs premium (§4.4, §6.6, §7).
