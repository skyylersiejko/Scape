# Realtime Database rules

Scape online runs on the free Spark plan: Realtime Database and Firebase Auth, no Cloud Functions. These rules are therefore the only server there is. A hostile player doesn't use our client, it talks to the database directly, and whatever the rules let through is true for everybody.

The rules are generated. Edit the sources in `lib/`, never `database.rules.json`.

| | |
|---|---|
| What each path must do | `docs/multiplayer/CONTRACT.md` §4 (accounts, matches, ranked play, disputes, `/config`) and `docs/multiplayer/SOCIAL.md` §4 (chat, friends, moderation). They are the specification, also where a rule here was once stricter. |
| How the rules language behaves | `docs/multiplayer/CONTRACT.md` §1, with the evidence in `spike/VERDICT.md` and `spike-p1/VERDICT-P1.md` |
| What the rules can't guarantee | `docs/multiplayer/CONTRACT.md` §10 and §12, `docs/multiplayer/SOCIAL.md` §8 |
| Output | `database.rules.json` at the repo root, named by `firebase.json` |
| Tests | `willow/test/rules/` |

## Commands

Run these from `willow/`.

| Command | What it does |
|---|---|
| `npm run rules:build` | Runs the checks, writes `../database.rules.json` for production, and prints its size and its largest expression. Commit the result. |
| `npm run rules:check` | Exits 1 if the committed file differs from a fresh build, for example after a contract change. |
| `node tools/rules/build.mjs --print [--test]` | Prints the rules; `--test` uses `TEST_LIMITS` (deadlines of a few seconds). |
| `npm run test:rules` | Runs the suites on the emulators (below). |

The generator is plain Node 24 with no dependencies. It imports the two contracts through Node's type stripping, which works because neither has runtime imports.

## How the file is built

| File | What it holds |
|---|---|
| `build.mjs` | The command line. |
| `lib/rules.mjs` | The assembly: `MODULES` says which function builds which top-level name. Also the size limits and the rendering. |
| `lib/checks.mjs` | The checks of every build, and `HARMLESS`, the list of their hits that are no holes. |
| `lib/params.mjs` | What the rules hard-code, read from the two contracts. |
| `lib/expr.mjs` | Expression helpers and the shared macros. |
| `lib/config.mjs` | `config`, `admins`, `mods` |
| `lib/accounts.mjs` | `usernames`, `profiles`, `em` |
| `lib/lobby.mjs` | `presence`, `mm/q` with its stamp `rate/{uid}/q`, `active`; the form of such a stamp, also for the cup's sign-ups |
| `lib/challenge.mjs` | `chal`, and who may be in no queue and no challenge meanwhile |
| `lib/matches.mjs` | `matches` |
| `lib/ranked.mjs` | `mm/r`, `ratings`, `history`, `lb`, `wallet`, `rk` |
| `lib/achievements.mjs` | `ach` |
| `lib/skins.mjs` | `shop`, and the check of a card back |
| `lib/cup.mjs` | `cup` |
| `lib/past.mjs` | `past` |
| `lib/lineage.mjs` | `lineage` |
| `lib/disputes.mjs` | `mod/disputes` |
| `lib/social.mjs` | `rate`, `friends`, `freq`, `blocks`, `prefs` |
| `lib/chat.mjs` | `chat`, `mchat`, `dm`, `dml` |
| `lib/mod.mjs` | `mod/s`, `mod/rb`, `mod/reports`, `mod/log` |
| `lib/premium.mjs` | `premium` |

- **A module** exports one function per name, `xxxRules(p)`, which returns that node's rules as a plain object. It reads no files and knows no other module, with six exceptions: `ranked.mjs` takes from `lobby.mjs` what both queues and both locks have in common, `lobby.mjs`, `ranked.mjs` and `matches.mjs` take from `challenge.mjs` what keeps challenges and queues apart, `social.mjs` takes the stamps of the casual queue and of the cup's sign-ups from `lobby.mjs`, `matches.mjs` takes `capOk` from `ranked.mjs`, `accounts.mjs` and `matches.mjs` take the check of a card back from `skins.mjs`, and `past.mjs` takes FINAL, when a claim is final, from `matches.mjs`.
- **`rules.mjs`** calls them in the order of `TOP_LEVEL_NAMES` (`contract.ts`). A name without a module stops the build, and so does a module without a name. It puts `mm` and `mod` together from two modules each, and adds the delete of a lock that is already gone to `active`.
- **`p`** has the limits, the ring sizes, formats (`p.re`), word lists (`p.vocab`), query caps and lengths. Some words have a rule of their own, such as each claim reason. When the contract adds or drops one of those, `params.mjs` stops the build and names the module that needs a new branch.
- **`buildRules({limits, rings})`** uses the production values by default. Tests pass `TEST_LIMITS` and `TEST_RINGS`.
- **`/config`** holds what the owner can change without a release. Rules read it with `CFG()`; a missing value must deny.
- **The file is plain ASCII.** The message format needs control and zero-width characters themselves in its regex, so `renderRules()` writes everything from U+007F up as a JSON `\uXXXX` escape, which JSON turns back into the character.

## Conventions

- **root and NR.** `root` is the database before the write. NR (`newData` walked up to the root) is the database after the whole multi-path update, so the rule for one path can ask for another path of the same update.
- **Null is an error.** `<`, `>=`, arithmetic, `+ ''` and method calls on a missing value are errors, and an evaluated error denies the whole rule, even under `!` or in one branch of an `||`. Guard what can be missing with `exists()`, `isNumber()` or `isString()` earlier in the same `&&` chain. Put branches with arithmetic after branches that can't fail. Missing data then denies.
- **Who, when and whether belong on the row.** A field's own `.validate` runs only when that field is written. In a row that can be overwritten, a client leaves a field out and keeps the old author, name or time. Check it in the row's `.write` or `.validate`, as `newData.child('by').val() === auth.uid`. The one exception is lobby presence (see the onDisconnect finding).
- **Every object asks for its children and refuses the rest:** `newData.hasChildren([…])` in its `.validate`, in every branch, and `$other: OTHER_FALSE`. Without the first it takes a string of any length in place of the object.
- **A parent's `.write` covers everything below it.** A part with a `.write` of its own is refused by name in the `.write` above: `!newData.hasChild('rv')`.
- **No priorities.** Any node can carry one beside its value, a text of any length that `val()`, `hasChildren()` and `$other` don't show. `rules.mjs` refuses them on every writable node; modules add nothing.
- **Write-once, no deletes.** `.validate` doesn't run on a delete, so a node whose existence matters asks for `!data.exists()` and `newData.exists()` in `.write`.
- **Server time.** Every `at` equals `now`, and deadlines compare `now` with stored server times.
- **Deletes and onDisconnect writes never look at the provider or at `email_verified`.** A token that changes while such a write is armed must not make it fail when it fires.
- **No backslash in a regex.** Rules read `\n` and `\u0000` as plain letters and have no `\s`.

## Macros

All are in `lib/expr.mjs`, each defined once. A module that writes one out by itself doesn't build.

| Helper | Gives |
|---|---|
| `and(…)`, `or(…)`, `not(e)`, `tern(c, a, b)`, `group(e)` | the operators, parenthesised by precedence |
| `NR(depth)` | the database after the update, from `depth` levels down |
| `NEW(f)`, `OLD(f)` | field `f` of the row after and before the write |
| `KEY(x)`, `SLOT(s, size)` | the action-log key of a number, the ring slot of a message |
| `IS_MOVE(a, t)` | "the payload `a` of an action is one of type `t`"; an error on null |
| `elapsed(at, ms)`, `max2(x, y)`, `DAY` | `now - at >= ms`, the larger one, the UTC day number |
| `re(regexp)`, `oneOf(words)` | a rules regex from a contract format or a word list |
| `enumCheck(words)`, `formatCheck(regexp)` | the `.validate` text of a word or a format |
| `IS_NUMBER`, `IS_STRING`, `IS_NOW`, `IS_ME`, `STRING(max)`, `OTHER_FALSE` | whole rules of one field |

| Macro | True when, or value |
|---|---|
| `AUTH`, `ACCOUNT`, `VERIFIED` | signed in; an email account; its address is verified |
| `EMAIL_PLAIN`, `EKEY`, `EM_OK` | the token's address can claim an inbox; that inbox's key; the inbox is this account's |
| `POSTER` | `ACCOUNT`, `VERIFIED` and `EM_OK`: may play ranked, post and write to friends |
| `ADMIN`, `MOD`, `STAFF` | an entry in `admins`, in `mods`, in either |
| `NAME(x)`, `FOLD(x)` | the node of x's username; the key of a name |
| `CFG(path)`, `CFGN(path)`, `CFG_AT(path, key, rest, tree)` | a `/config` value; "it is a number"; the node at a computed key |
| `NOTMUTED`, `RBAN(x)`, `PREMIUM` | the writer isn't muted; x is banned from ranked; the writer has premium |
| `BUMPED(kind, depth, x)` | this update stamps the writer's `rate` row of that kind, for target `x` |
| `TEXT(maxKey, node)` | a message of at most `config/limits/<maxKey>` characters |
| `LOGGED(depth, act, tgt, ...same)` | the row's `log` names a new `mod/log` entry with this act and target, and the same values in the fields `same` |
| `NOOP_DELETE` | a delete of nothing, by anyone signed in |
| `queryFirst(child, max)`, `queryLast(child, max)` | a list read ordered by `child`, with a limit of at most `max` |
| `UID`, `MID` | the regexes of a uid and of a match, report or log id, for `matches(…)` |

## The checks

Every build runs them, so `rules:build`, `rules:check` and every suite stop at the first mistake they know. Each message names the path and says what to do.

| Check | Stops |
|---|---|
| `staff` | a `.write` at, above or below `admins` and `mods`: only the console appoints staff |
| `index` | a `.read` by a query without its `.indexOn` |
| `other` | a writable object without `$other: false` |
| `bare` | a writable object that a plain value can replace, because some branch doesn't ask for `hasChildren` |
| `field` | a writable field that an object can replace, because nothing checks its type |
| `nested` | a part with its own `.write` that a `.write` above covers without refusing it by name |
| `row` | in a row that can be overwritten, a field whose check on `auth`, `now`, `data`, `root` or the rest of the row isn't on the row too |
| `config` | a rule that a missing `/config` value makes true: `!==`, `!` and `?:` on it, or a comparison with something that may be missing too |
| `regex` | a backslash in a rule |
| `macro` | macro text written out in a module |
| sizes | a file over 256 KiB, an expression over 16 KiB, `email_verified !== false` |

The checks work out what a rule can come to: true, false, null or another value, given what the check assumes. So a condition in one branch of an `||` counts for nothing, and a field that may only keep its value needs no second check.

**`HARMLESS`**, at the top of `lib/checks.mjs`, lists the hits that are no holes, each with its reason. Add a line only when nobody gains anything by it. A line that is no longer needed stops the build too, so it goes when the rule is fixed.

**What they can't find:**

- a condition that is missing everywhere, a wrong number, a wrong name, or a rule that does the wrong thing correctly;
- an unbounded string (give every string a `STRING(max)`, a format or a word list);
- an object inside a row, without a `.write` of its own, that a write to the rest of the row leaves as it was (no path has one today).

A clean build proves nothing. The emulator suites are the authority.

## Tests

The suites need Scape's emulators: `firebase.json` puts Auth on 127.0.0.1:9199 and the database on 127.0.0.1:9100 (not the Firebase defaults, which another project on the same machine may be using). `npm run test:rules` uses these addresses. Without `FIREBASE_DATABASE_EMULATOR_HOST`, only the tests that need no emulator run.

```sh
RULES_NS_PREFIX=demo-scape-me npm run test:rules -- --maxWorkers=1
```

Each suite loads its rules into a namespace of its own, `<prefix>-<suite>`, and empties it when it opens. The prefix is `demo-scape-rules` unless `RULES_NS_PREFIX` says otherwise. **Two people who test at the same time need two prefixes**, or each one's rules replace the other's in the middle of a run.

`test/rules/helpers.ts`:

| Helper | What it gives |
|---|---|
| `openSuite(name, limits?, rings?)` | the suite `s`, with the test rules loaded; `RINGS` are the ring sizes to pass to the update builders |
| `s.anon()`, `s.asGuest(uid)` (also `s.as(uid)`) | clients: a stranger, a guest |
| `s.asAccount(uid, {verified, email})` | an email account: the token alone. Verified by default; `email: null` is a token without an address |
| `await s.asAdmin(uid)`, `await s.asMod(uid)` | a verified account, with its entry in `admins` or `mods` |
| `await s.seedConfig()` | the test values of `/config`, the reserved usernames and the lobby chat's first head |
| `await s.seedPlayer(uid, {n, email, at})` | an account that may play ranked and post; returns `{uid, db, n, k, email}` |
| `s.put`, `s.patch`, `s.get` | the owner's hand, past the rules |
| `seedMatch`, `move`, `logClaim`, `presenceValue`, `upd`, `uid`, `cast`, `newMid`, … | matches and moves, fresh ids |

Two more files are shared: `ranked-world.ts` (players with ratings, ranked matches at every stage) and `social-world.ts` (`openSocial`, `bentRows`, `byField`, `refusesThenTakes`, `raw` for requests that the SDK would never send).

- The emulator's `now` is real time. A deadline test seeds old times through `s.put` or really waits.
- A client-clock value is offset by ±1000 ms, never 0, so it can't equal `now` by accident.
- Where a refusal is the point, show in the same test that the right writer, token or value passes. Otherwise a typo in the update looks like a rule that works.

| Suite | Covers |
|---|---|
| `generator` | the committed file is fresh; names, sizes, ASCII; the macros against the contracts' functions; each check with a mistake it must find and the right form it must let pass (no emulator) |
| `config` | who reads and writes `/config`, `admins` and `mods`; every value a rule reads is in both config files |
| `default-deny` | everything not listed; containers; lists without their query; every Phase 1 area for strangers, other players and tokens that don't qualify |
| `partial-writes` | rows of a match, the lobby and the queue, written field by field |
| `presence`, `queue`, `pairing`, `setup`, `moves`, `match-presence`, `result` | the lobby, the casual queue and the match, path by path |
| `head-v2`, `final-v2`, `noancient` | the counters of the head and the action budget; when a result is final; the ranked forfeit for not picking an Ancient |
| `clocks` | the times in the head: every other number than the true one refused; to the millisecond when a waiting player may claim a timeout or the win on time, and when a player can't play on; no timeout, whoever claims it, before its own `due` |
| `action-text` | an action's payload: the characters every canonical action can hold (no emulator), then only a type there is, printable ASCII and at most `actionMaxLen` characters under the rules, the longest action of every type accepted |
| `accounts` | usernames, profiles and inboxes |
| `ranked-queue`, `ranked-pair` | who may queue for ranked, and the pairing with its frozen ratings, stakes and limits |
| `apply`, `wallet`, `leaderboard` | the rating change of a match, once and whole, with a property test; SP; the season's board |
| `achievements` | `ach`: what ratings, days and matches prove, the seven of the player's own word, who writes and reads |
| `skins` | card backs in the profile and in a commit: the form, each locked part with and without its rows; the shop: the price, what was earned, all purchases together |
| `cup` | the Saturday Cup: each ranked game handed in once, only what the rating proves, its hours and points, and the first place; the sign-ups, whose number moves by one with the writer's own row and in no other way |
| `ranked-dispute`, `disputes`, `ruling` | disputes, their records and reviews, an admin's ruling, and the whole way by the players themselves |
| `reused-id` | a match id is never used twice: no new match on an id under which either player has a history row, a dispute record or a count naming it, also after the real prune |
| `social-rings`, `social-lobby`, `social-mchat`, `social-dm` | the three chats: numbers, slots, field-by-field writes, two writers at once, and what each chat asks for besides |
| `social-friends`, `social-limits`, `social-reports`, `social-modlog` | friends and blocks; gaps, daily limits and slow mode; reports with their evidence; mutes, bans, deletions and the log |
| `social-reads`, `social-who`, `social-text` | who reads what by which query; 22 acts by 13 kinds of people; every character of a message against `TEXT_RE` |
| `social-production`, `social-priority` | the committed file with the launch values and the real ring sizes; priorities |

## Changing a rule

1. Change the contract first: its text and its `.ts` file. Anything incompatible needs a new `PROTOCOL_VERSION`.
2. Write the rule in its module, from the macros and `p`. Start with `AUTH`, check types before you compute, and keep who, when and whether on the row.
3. Run `npm run rules:build`. If a check stops it, fix the rule; `HARMLESS` is for hits that nobody can use.
4. Test it on the emulator: one case that passes and at least two that don't for every branch, a missing value for every `/config` key it reads, and for a row that can be overwritten, writes that leave each field out.
5. Weaken each new condition once and see that a test fails. If none does, write down which other condition covers it.
6. Commit the sources and `database.rules.json` together. After a merge, build the file again; never merge it by hand.

A **new top-level name** also goes into `TOP_LEVEL_NAMES` of `contract.ts` and into `MODULES` of `rules.mjs`. A **new macro** goes into `expr.mjs`, with a pattern in `MACRO_MARKS` that gives away a hand-written copy. If it repeats a function of a contract, the generator suite compares the two.

## The onDisconnect finding

On the emulator, an armed `onDisconnect().update(…)` is checked child by child when it is armed: first `{on: false}`, then `{at}`, each merged with the stored row.

- **update().** A row rule that reads a sibling (`newData.child('at').val() === now`, or `hasChildren([...])` on a row that doesn't exist yet) denies the armed update. The presence client arms `update({on: false, at})` before its first `set()`. Lobby presence therefore accepts the fragment `{on: false, at}`, and on a row that is online a write that moves only `at`, whatever its name, once the row's gap has passed (2 s after its stored `at`): so the client arms the update once per connection, after that gap. When the update fires, it merges with the stored row and keeps `n` and `st`.
- **set().** An armed `onDisconnect().set(…)` is checked as one value. Match presence keeps `at === now` on the row, because the abandon clock depends on it, so its client must arm `set()`.

A fired onDisconnect write that fails its rules is dropped silently, and an `update()` child by child: inside the presence gap the fired `at` is dropped and `on: false` lands. That is why nothing that a player's going offline needs can change during a session.

## Checks that back each other up

Mutation checks weakened every condition of the rules in turn (Phase 0: the lobby and the match; Phase 1: everything, about 3,500 weakened versions). A test caught every one except these, which another term also enforces, so no test can tell the two apart. Keep both.

| Term | Also enforced by |
|---|---|
| action: `h === NR head/h` | head: `h === NR actions/KEY(seq)/h` (and the other way round) |
| meta: `$mid` has the mid format | the claim slots and locks check the format, and meta requires both in NR |
| meta: `a === auth.uid` | claim slot and lock: `NR meta/a === auth.uid` |
| meta: both entries queued with the current `v` | claim slot: the root entry has the current `v` |
| meta: neither entry claimed | the claim slot is write-once (and the other way round) |
| meta: `b` not in a match | the `active` lock is write-once (and the other way round) |
| claim slot and lock: `NR meta/a === auth.uid` | meta must be created in the same update, by `a` |
| claim: `seq === NR head/seq` | the only new action an update can write is at `KEY(NR head/seq)` |
| head: `claimAbandon` needs `ABANDON_OK` | the `abandon` claim it must carry needs `ABANDON_OK` |
| claim slot of `mm/r`, `rk/pend`: the same terms as `mm/q` and `active` above | meta, in the same way |
| meta: `!data.exists()` | the claim slots: no root meta of that id |
| meta: `ranked` with the ranked fields, never without | `rk/pend`: the NR meta is ranked; the meta's `.validate` |
| the word lists of `mode`, `why` and `k` on the field | the `.write` of the row names each word |
| head: no claim while `toAct` is set | claim: NR `head/toAct` is empty |
| head: a timeout needs somebody else who is to move | a finished game has a result; whoever is to move may do anything anyway |
| action, claim: the writer is a player of the match | the head; `w === auth.uid` |
| claim: `seq` is at least 1 and its action is new | the only new action is at NR `head/seq` |
| FINAL and `applied`: there is a claim | its fields and its `ok` don't exist without one |
| `applied`, `ratings`, `history`, `wallet`, `rk/pair`: the match is ranked | each other |
| `history`: write-once, nothing applied before, never `ruled` for nobody | `applied` is new; no apply after a ruling for nobody |
| `wallet`: `fw` is a whole number from 0 up | it is today or the old value |
| `usernames`: an email account, its own uid, no profile yet | `profiles` |
| `rk/dz`, `rk/pz`, dispute record: the writer is a player of the match | only a player has a dispute |
| `rk/pz`: no marker and no dispute yet | `rk/dz`, and the locks: the two can't meet again before |
| ruling, `rk/dz`, review: an admin, who is also the log entry's `by` | `mod/log` |
| review: the record exists | the row's required fields |
| `auth != null`, type and `/config` guards, `limitToLast !== null` | without them the next term is an error, which refuses |
| a name in a row's `hasChildren`; a field's own rule for `by`, `at`, `n`, `s`, `mu`, `until` | the row compares that field |
| chat head: `s` is the old one + 1; head and slot: the two players or friends | the other one of the two |
| `friends`: the writer and both requests | the row of the other direction |
| `BUMPED`: the old stamp isn't from this millisecond, for `fr`, `blk`, `rep` | the stamp's `x` is this row, which is new (in the chats nothing else does it; tested) |
| `rate`: the list of kinds | other kinds have no limits |
| text: at least one character; `st` on the field: staff | `TEXT_RE`; the row |
| `mod/s`: nobody mutes itself | nobody mutes an admin, only an admin a mod |
| reports: the format of `lo` and `hi`; that they, or the match, name `tgt` | they equal the writer or `tgt`; the stored message is by `tgt` |
| reports and log: the lists of kinds and acts, the length of `q` | each branch names its own; `q` equals a stored text |
| log: the slot of a deletion, the format of a dispute key | the stored message; the record must exist |
