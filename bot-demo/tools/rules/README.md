# Realtime Database rules

Scape online runs on the free Spark plan: Realtime Database and Firebase Auth, no Cloud Functions. These rules are therefore the only server there is. A hostile player doesn't use our client, it talks to the database directly, and whatever the rules let through is true for everybody.

The rules are generated. Edit the sources in `lib/`, never `database.rules.json`.

| | |
|---|---|
| What each path must do | `docs/multiplayer/CONTRACT.md` §4 (accounts, matches, ranked play, disputes, `/config`) and `docs/multiplayer/SOCIAL.md` §4 (chat, friends, moderation). They are the specification, also where a rule here was once stricter. |
| How the rules language behaves | `docs/multiplayer/CONTRACT.md` §1, with the evidence in `spike/VERDICT.md` and `spike-p1/VERDICT-P1.md` |
| What the rules can't guarantee | `docs/multiplayer/CONTRACT.md` §10 and §12, `docs/multiplayer/SOCIAL.md` §8 |
| Output | `database.rules.json` at the repo root, named by `firebase.json` |
| Tests | `bot-demo/test/rules/` |

## Commands

Run these from `bot-demo/`.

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
| `lib/lobby.mjs` | `presence`, `mm/q`, `active` |
| `lib/matches.mjs` | `matches` |
| `lib/ranked.mjs` | `mm/r`, `ratings`, `history`, `lb`, `wallet`, `rk` |
| `lib/disputes.mjs` | `mod/disputes` |
| `lib/social.mjs` | `rate`, `friends`, `freq`, `blocks`, `prefs` |
| `lib/chat.mjs` | `chat`, `mchat`, `dm` |
| `lib/mod.mjs` | `mod/s`, `mod/rb`, `mod/reports`, `mod/log` |

- **A module** exports one function per name, `xxxRules(p)`, which returns that node's rules as a plain object. It reads no files and knows no other module, with one exception: `ranked.mjs` takes the claim slot of `mm/r` from the one of `mm/q`.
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
| `elapsed(at, ms)`, `max2(x, y)`, `DAY` | `now - at >= ms`, the larger one, the UTC day number |
| `re(regexp)`, `oneOf(words)` | a rules regex from a contract format or a word list |
| `enumCheck(words)`, `formatCheck(regexp)` | the `.validate` text of a word or a format |
| `IS_NUMBER`, `IS_NOW`, `IS_ME`, `STRING(max)`, `OTHER_FALSE` | whole rules of one field |

| Macro | True when, or value |
|---|---|
| `AUTH`, `GUEST`, `ACCOUNT`, `VERIFIED` | signed in; anonymous; an email account; its address is verified |
| `EMAIL_PLAIN`, `EKEY`, `EM_OK` | the token's address can claim an inbox; that inbox's key; the inbox is this account's |
| `POSTER` | `ACCOUNT`, `VERIFIED` and `EM_OK`: may play ranked, post and write to friends |
| `ADMIN`, `MOD`, `STAFF` | an entry in `admins`, in `mods`, in either |
| `NAME(x)`, `FOLD(x)` | the node of x's username; the key of a name |
| `CFG(path)`, `CFGN(path)`, `CFG_AT(path, key, rest, tree)` | a `/config` value; "it is a number"; the node at a computed key |
| `NOTMUTED`, `RBAN(x)` | the writer isn't muted; x is banned from ranked |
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

- **update().** A row rule that reads a sibling (`newData.child('at').val() === now`, or `hasChildren([...])` on a row that doesn't exist yet) denies the armed update. The presence client arms `update({on: false, at})` before its first `set()`. Lobby presence therefore never compares two fields of the row, checks the name on the field `n` alone, and accepts the fragment `{on: false, at}`. When the update fires, it merges with the stored row and keeps `n` and `st`.
- **set().** An armed `onDisconnect().set(…)` is checked as one value. Match presence keeps `at === now` on the row, because the abandon clock depends on it, so its client must arm `set()`.

A fired onDisconnect write that fails its rules is dropped silently. That is why no presence rule reads anything that can change during a session.

## Checks that back each other up

In Phase 0 a mutation check weakened each rule term of presence, the queue, `active` and `matches` in turn. A test caught every one except these, which another term also enforces, so no test can tell the two apart. Keep both.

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
