# Realtime Database rules (Phase 0)

The security rules for Scape online play on the free Spark plan: Realtime Database plus Anonymous Auth, no Cloud Functions. Clients are trusted to run the same engine. The rules enforce identity, consent, order, turn ownership, timing and the shape of every write; peers enforce game legality by replaying each other's moves.

The rules are generated. Edit the sources in `lib/`, never `database.rules.json`.

| | |
|---|---|
| Spec | `docs/multiplayer/CONTRACT.md`, §4 (paths and who writes what) and §6 (the match lifecycle) |
| Constants, regexes, vocabularies | `bot-demo/src/net/contract.ts`, imported by the generator; nothing is copied by hand |
| Output | `database.rules.json` at the repo root, named by `firebase.json` (`"database": {"rules": "database.rules.json"}`) |
| Tests | `bot-demo/test/rules/` |

## Commands

Run these from `bot-demo/`.

| Command | What it does |
|---|---|
| `npm run rules:build` | Writes `../database.rules.json` for the production `LIMITS` and prints its size and its largest expression. Commit the result. |
| `npm run rules:check` | Exits 1 if the committed file is missing or differs from a fresh build, for example after a rules or contract change. |
| `node tools/rules/build.mjs --print [--test]` | Prints the rules; `--test` uses `TEST_LIMITS` (deadlines of a few seconds). |
| `npx tsc -p test/rules` | Type-checks the rules suites (the root `tsconfig.json` covers `src/` only). |

The generator is plain Node 24 with no dependencies. It imports `contract.ts` through Node's type stripping, which works because `contract.ts` has no runtime imports.

### Tests

The suites need the Realtime Database and Auth emulators. They skip when `FIREBASE_DATABASE_EMULATOR_HOST` is unset.

```sh
FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 npx vitest run test/rules --maxWorkers=4
```

`npm run test:rules` sets the same hosts by default. The `emulators` block of `firebase.json` puts Auth on 127.0.0.1:9199, the database on 127.0.0.1:9100 and the UI on 4010 (not the Firebase defaults, which another project on the same machine may be using). To start them, use a `demo-` project, which never touches a real one: `firebase emulators:start --only auth,database --project demo-scape-rules`.

- **Rules and namespaces.** Each suite builds its rules from `TEST_LIMITS` (turnMs 3 s, abandonMs 3 s, maxSeq 60, …). It loads them into its own namespace, `demo-scape-rules-<suite>`, which is cleared when the suite opens. The emulator's `now` is real time, so the deadline tests really wait.
- **Clients and seeding.** Every client signs in as an anonymous guest (`sign_in_provider: 'anonymous'`). Setup data goes in over REST as the owner (`Authorization: Bearer owner`), which bypasses the rules.
- **Times.**
  - A client-clock value is offset by ±1000 ms, never 0, so it can't equal `now` by accident.
  - A seeded `at` that a test expects to be rejected is older than the write: right after a `set()`, the old `at` can still equal `now`.
- **Size caps.** The test helper builds the rules text through the generator's size check before it calls `initializeTestEnvironment`, so oversized rules never reach the shared emulator.

| Suite | Covers |
|---|---|
| `generator` | the committed file is fresh; determinism; the size caps (offline); `KEY` against `actionKey` for 1…3000; test vs production rules; `$other: false` on every writable object; bad limits; helper precedence |
| `presence` | lobby presence, the fb client's onDisconnect sequence, the online query |
| `queue` | join, leave, stale delete, too-old delete (`queueMaxAgeMs`), the claim slot on its own, onDisconnect remove, the queue query, also from a player's own position (`startAt`) |
| `pairing` | the pairing update (consent, all or nothing), claim races, `active/{uid}` |
| `setup` | commit, reveal and pick, in order; match reads |
| `moves` | the start marker, moves, turn ownership, timeouts, concede, abandon, the action log |
| `match-presence` | match presence and its onDisconnect |
| `result` | claims (log-based and `noreveal`), ok, disputes and FINAL, voids |
| `default-deny` | everything not listed |

## Layout

| File | What it holds |
|---|---|
| `build.mjs` | The CLI (`--check`, `--print`, `--test`). |
| `lib/rules.mjs` | Assembles the tree, serialises it (2-space JSON in insertion order, final newline) and checks the size caps. Pure: no file or network access. |
| `lib/params.mjs` | Everything the rules hard-code, read from `contract.ts`. Fails loudly if a vocabulary the rules were written for changes. |
| `lib/expr.mjs` | Expression helpers and macros. |
| `lib/lobby.mjs` | `presence`, `mm/q`, `active`. |
| `lib/matches.mjs` | `matches/{mid}`. |

## Conventions

- **root and NR.** `root` is the database before the write. NR (`newData` walked up to the root) is the database after the whole multi-path update, so the rule for one path can require another path of the same update. Inside a match the rules walk up only to the match node (`newData.parent()…`), to keep the expressions short.
- **Null is an error.** `<`, `>=`, arithmetic, string concatenation and method calls on a missing value are errors. An error anywhere that is evaluated denies the whole rule, even under `!` or inside an `||` branch.
  - Every value that can be missing is guarded with `exists()`, `isNumber()` or `isString()` earlier in the same `&&` chain (`&&`, `||` and `?:` short-circuit).
  - Branches that do arithmetic come after branches that can't error.
  - Missing data therefore fails closed.
- **Write-once, no deletes.** `.validate` doesn't run on a delete, so every node whose existence matters checks `!data.exists()` and `newData.exists()` in `.write`. Nothing can be deleted unless listed below.
- **Exact shapes.** Every writable object lists its fields and has `$other: {".validate": false}`. A generator test checks this.
- **Server time.** Every `at` is written with `serverTimestamp()` and must equal `now`. Deadlines compare `now` with stored server times; no client clock is trusted.
- **Grants sit at the written path or above it.** A grant on a child doesn't allow writing its parent. Writing any of these as a whole is denied: `presence`, `mm`, `mm/q`, `active`, `matches`, `matches/{mid}`, `setup`, `actions` or `result`.

## Macros

From `lib/expr.mjs`:

| Macro | Expands to |
|---|---|
| `and(…)`, `or(…)`, `not(e)`, `tern(c, a, b)` | `&&`, `\|\|`, `!` and `?:`, parenthesised by precedence (`or` is always parenthesised) |
| `AUTH` | `auth != null` |
| `NR(d)` | `newData` plus `d` × `.parent()`: the post-write root, from `d` levels down |
| `KEY(x)` | `'s' + x` padded to 6 digits with a ternary chain. It matches `actionKey(n)` in `contract.ts`; a test checks every n from 1 to 3000. `x` must already be known to be a number. |
| `elapsed(at, ms)` | `now - at >= ms`; the caller guards `at` with `isNumber()` first |
| `max2(x, y)` | `(x > y ? x : y)` |
| `re(regexp)` | a rules regex literal from a contract RegExp: anchored, no flags, no `/` |
| `oneOf(words)`, `enumCheck(words)`, `formatCheck(regexp)` | `.validate` checks for vocabularies and formats |
| `OTHER_FALSE` | `{".validate": false}`, for `$other` |

From `lib/matches.mjs`:

| Macro | Meaning |
|---|---|
| `M(sub)`, `Mx(prefix, expr, suffix)` | `root.child('matches/' + $m + …)`: the match before the write |
| `MA`, `MB` | the players, from root `meta/a` and `meta/b` (meta is never edited) |
| `PART` | the writer is `MA` or `MB`. Every match rule checks it, so `MA` and `MB` exist after it. |
| `OTHER` | the participant who isn't the writer |
| `ABANDON_OK` | the writer's opponent has match presence `on === false`, with a numeric `at` at least `abandonMs` old |
| `FINAL` | a claim exists, no dispute exists, and the claim is final (see the result rules below) |

## The rules, path by path

Every write needs `auth != null`. "Participant" means `auth.uid` is `meta.a` or `meta.b` of the match.

### `presence/{uid}` = `{on, at, n, st?}`: lobby presence

- **Write:** the owner only, and never deleted.
  - `on` is a boolean and `at === now`.
  - `n` matches `GUEST_NAME_RE`.
  - `st` is optional: `lobby`, `queue`, `match` or `willow`.
  - No other fields.
- **Row shapes:** a row is `{on, at, n, st?}`, or a fragment without `n` and `st` that is never online. The fragment exists because of how the client arms its onDisconnect (see the onDisconnect section below). No rule here compares two fields of the row, so the armed `onDisconnect().update({on: false, at})` passes both when it is armed and when it fires.
- **Read:** any signed-in user may read one row. The whole node is readable only through the online query `orderByChild('on').equalTo(true).limitToFirst(n)`, `n ≤ 200` (`.indexOn: ["on"]`).

### `mm/q/{uid}` = `{at, v, claim?}`: the casual queue

- **Join or re-join:**
  - only the owner, and only while not in a match (`active/{uid}` absent);
  - only over an entry without a claim;
  - the new value has no claim, `v === PROTOCOL_VERSION` and `at === now` (a write that doesn't re-stamp `at` is denied).
- **Leave:** the owner may delete its own entry at any time, claimed or not, also through `onDisconnect().remove()`.
- **Stale delete:** anyone signed in may delete an entry once both hold:
  - the owner's presence isn't `on === true` (or is missing);
  - `now - at >= queueStaleMs`.

  A stale entry can be deleted, never rewritten.
- **Too-old delete:** anyone signed in may delete an entry, claimed or not, once `now - at >= queueMaxAgeMs` (10 min), whatever the owner's presence says. A presence row is its owner's own write and needs no connection, so an entry whose owner only claims to be online must still expire. Like a stale entry, it can be deleted, never rewritten. The owner's re-join re-stamps `at`, so a player who waits that long goes to the back of the queue.
- **Claim slot `mm/q/{uid}/claim` = `{by, m}`:** written once, only inside the pairing update, and never edited or deleted (it goes with its entry).
  - `by === auth.uid`;
  - `m` has the mid format;
  - the entry has the current `v`;
  - root `matches/{m}/meta` is absent and NR `matches/{m}/meta/a === auth.uid`;
  - `{uid}` is NR `meta/a` or `meta/b`.
- **Read:** the owner may read its own entry. Signed-in users may read the queue only as `orderByChild('at').limitToFirst(n)`, `n ≤ 100` (`.indexOn: ["at"]`), with or without a `startAt`. A client whose entry is not among the first 100 also reads from its own position, `startAt(at, uid)`.

### `active/{uid}` = mid: one match per player

- **Set:** only in the pairing update that creates that match (root meta absent, NR meta present), written by its `a`, for one of its two players. It is never overwritten.
- **Clear (delete only):** by the owner or a participant of that match, either once the match has a claim, a void or a dispute (also one written in the same update), or when the match doesn't exist.
- **Read:** the owner only.

### Pairing: `matches/{mid}/meta` = `{a, b, mode, v, at}`

Created once, by `a` (`a === auth.uid`), in one multi-path update: `pairUpdate(mid, a, b, TS)` of `contract.ts`. That update writes meta, both claim slots and both `active` locks.

The meta rule requires:

- **On root:**
  - both entries queued with the current `v`, and unclaimed;
  - `b` online (`presence/{b}/on === true`);
  - neither player in a match.
- **In NR:** both claims and both locks point at this `mid`.
- **Values:**
  - `mid` is a 20-character push id;
  - `b` is a valid uid other than `a`;
  - `mode === 'casual'`, `v === PROTOCOL_VERSION`, `at === now`.

Meta is never edited or deleted. When several pairings race for the same player, exactly one wins (the claim slot is write-once).

### `matches/{mid}/setup/{c,r,anc}/{uid}`: the handshake

Each is written by the owner, a participant, once, while the match has no result, with `at === now` and exact fields.

- `c/{uid}` = `{h, at}`: `h` is 64 lowercase hex characters.
- `r/{uid}` = `{s, at}`: only once both commits exist on root; `s` is 64 lowercase hex characters.
- `anc/{uid}` = `{d, at}`: only once both reveals exist on root; `d` is one of `ANCIENT_IDS`.

### `matches/{mid}/head` = `{seq, by, at, toAct, h}`

Every head write needs all of these:

- a participant writes it, and `by === auth.uid`;
- `at === now` and `seq` is a number;
- `h` has the digest format;
- `toAct` is `''`, `a` or `b`;
- root has no result (any claim, dispute or void freezes the log);
- it is never deleted.

It is then one of two kinds:

- **Start marker:**
  - no head exists yet, and `seq === 0`;
  - both picks exist in NR (the second picker may add its pick in the same update);
  - `toAct !== ''`.
- **Move:** `seq === data.seq + 1` and `seq ≤ maxSeq`. NR `actions/KEY(seq)` exists, and `h` equals its `h`. With `T` as that action's type:
  - **Ending.** `toAct === ''` exactly when the same update writes the claim for this `seq`. A `concede` or `claimAbandon` must end the game.
  - **Who may write it** (any one of these):
    - the pending player (`data.toAct`), with any action;
    - either player, any time, if `T === 'concede'`;
    - the waiting player (`data.toAct` is the other one), if `T === 'claimTimeout'` and `now - data.at >= turnMs`.
  - **Abandon.** `T === 'claimAbandon'` needs `ABANDON_OK`, whoever writes it.

### `matches/{mid}/actions/{key}` = `{n, by, t, a, at, h}`

Write-once and never deleted, by a participant, only together with its head:

- `n` is a number ≥ 1, `key === KEY(n)`, and `n === NR head/seq`;
- `h === NR head/h`;
- `by === auth.uid` and `at === now`;
- `t` is one of `ACTION_TYPES`;
- `a` is 1…`actionMaxLen` characters and begins with `{"t":"<t>"` (what `encodeAction` writes).

The head rule requires the action, and the action rule requires the head, so a move is the pair or nothing.

### `matches/{mid}/presence/{uid}` = `{on, at}`: match presence

- **Write:** the owner, a participant; never deleted; still writable after the result.
- **Fields:** `on` is a boolean. Every write stamps `at === now`, checked on the row, because the abandon clock and FINAL read `at`.
- **onDisconnect:** the client arms `onDisconnect().set({on: false, at: TS})`. An armed `update()` is denied here (see the onDisconnect section below).

### `matches/{mid}/result`

Nothing under `result` is edited or deleted. Every write is made once, by a participant.

- **`claim`** = `{w, why, by, at, seq?, h?}`:
  - `by === auth.uid` and `at === now`;
  - `w` is `a` or `b`;
  - no void and no dispute, on root or in the same update.

  Then one of two kinds:
  - **Log-based** (`game`, `concede`, `afk`, `abandon`), in the same update as the ending move:
    - `seq` (≥ 1) and `h` equal NR head's;
    - the action at `KEY(seq)` is new in this update;
    - NR `head/toAct === ''`.

    By reason:
    - `concede` needs `T === 'concede'` and names the opponent.
    - `abandon` needs `T === 'claimAbandon'`, names the writer and needs `ABANDON_OK`.
    - `game` and `afk` can't ride on a concede or an abandon.
    - `afk` also needs `T === 'claimTimeout'`, and the idle player loses (the player who was `toAct` before the move).
  - **`noreveal`** (no `seq`, no `h`):
    - no head yet, and the writer names itself;
    - both commits exist, the writer revealed and the opponent didn't;
    - `now - max(commit ats) >= revealMs`.
- **`ok/{uid}`** = `now`: the claimer's opponent, once a claim exists.
- **`dispute/{uid}`** = `{seq, why, at}`:
  - the owner writes it;
  - no void, on root or in the same update;
  - no FINAL claim;
  - `seq` is an integer 0…maxSeq;
  - `why` is one of `DISPUTE_WHYS`;
  - `at === now`.

  A dispute is allowed with no claim at all (a mismatch in the middle of a game).
- **FINAL**, read from root: a claim, no dispute, and any one of these, where `O` is the claimer's opponent:
  - the claim is a forfeit (`abandon`, `noreveal`);
  - `ok/{O}` exists;
  - `O`'s match presence is off, with an `at` at least `abandonMs` old;
  - `O` is online, and both the claim's `at` and `O`'s presence `at` are at least `confirmMs` old.

  A missing presence row satisfies neither of the last two.
- **`void`** = `{why, by, at}`:
  - `by === auth.uid` and `at === now`;
  - no claim and no dispute, on root or in the same update.

  Then one of:
  - `noshow`: the writer committed (possibly in this update), the opponent didn't, and `now - meta.at >= noShowMs`;
  - `noancient`: both reveals exist, the writer picked (possibly in this update), the opponent didn't, and `now - max(reveal ats) >= ancientMs`;
  - `stale`: `now - meta.at >= staleMatchMs`;
  - `maxseq`: a head exists with `seq >= maxSeq`.

### Reads and the default

- `matches/{mid}` and everything below it: readable by the two participants.
- **Everything not listed above is denied, read and write.** That includes:
  - the legacy top-level names (`users`, `gameRooms`, …);
  - everything from P1 onwards: ratings, the leaderboard, chat, friends and admin.

## Where the rules are stricter than CONTRACT.md

Every honest client passes all of these. They close holes that a modified client could use.

1. **`claimAbandon` needs `ABANDON_OK` even from the pending player.** CONTRACT §4.7 rule 1 lets the pending player write any action. The claim needs the absence anyway, and this keeps the head and claim rules from disagreeing.
2. **`concede` and `claimAbandon` must end the game** (head `toAct === ''`, together with the claim). The reducer always sets a winner for both.
3. **An `afk` claim must not name the idle player as winner.** The idle player is root `head/toAct`, the pending player before the move.
4. **`t` must be one of `ACTION_TYPES`**, not just any string of 1–32 characters. `a` must begin with `{"t":"<t>"`; the contract marks this as a "should", and the computed `beginsWith` works on the emulator.
5. **Claims, voids and disputes exclude each other within one update** as well as on root (NR checks).
6. **`active/{uid}` may be cleared in the same update that writes the claim, void or dispute** (NR), not only afterwards.
7. **Lobby presence accepts an offline fragment without `n` and `st`.** Nothing the rules rely on gets looser: a fragment is never online, so it never shows in the online query and never satisfies pairing's `presence/{b}/on === true`.

## Checks that back each other up

A mutation check weakened each rule term in turn and ran the suites against it. Every term was caught by a test except the ones below. Each of these is also enforced by another term, so no test can tell the two apart. Keep both, as defence in depth, but know that the tests won't notice if one of a pair goes.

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

## The onDisconnect finding

On the emulator, an armed `onDisconnect().update(…)` is checked child by child when it is armed: first `{on: false}`, then `{at}`, each merged with the stored row.

- **update().** A row-level rule that reads a sibling (`newData.child('at').val() === now`, or `hasChildren([...])` on a row that doesn't exist yet) denies the armed update. fb's presence client arms `update({on: false, at})` before its first `set()`. Lobby presence therefore never compares two fields of the row, and it accepts the fragment `{on: false, at}`. When the update fires, it merges with the stored row and keeps `n` and `st`.
- **set().** An armed `onDisconnect().set(…)` is checked as one value. Match presence keeps its row-level `at === now`, because the abandon clock depends on it, so its client must arm `set()`, as CONTRACT §4.6 says.

A fired onDisconnect write that fails its rules is dropped silently. That is why no presence rule reads anything that can change during a session.

## Size guards

`lib/rules.mjs` throws in three cases:

- the serialized file is over 256 KiB, Firebase's documented cap;
- any single expression is over 16 KiB (an expression of about 256 KiB crashed the emulator's parser);
- an expression uses `email_verified !== false`. Guests have no such claim, so write `=== true`.

`rules:build`, `rules:check` and the test helpers all go through this check, so oversized rules are never loaded into an emulator. Today the file is 29,180 bytes (11% of the cap). The largest expression is `matches/$m/result/claim .write`, at 5,494 bytes (34% of 16 KiB).

## What the rules cannot enforce

- **Game legality.** The rules can't run the engine: any well-formed action passes if the writer may move. Peers replay every action and dispute on a mismatch, and a Phase 0 casual match then ends as no contest.
- **The winner of a `game` claim.**
  - **What the rules check:** the claim rides on the ending move, and `w` is a player.
  - **What only the opponent can check:** who really won. Its replay checks this, and it disputes instead of writing `ok`.
  - **The weak spot:** a false claim becomes final if the opponent stays online and silent for `confirmMs`, or offline for `abandonMs`.
- **Hashes.** The rules can't hash. Peers check that a reveal matches its commit (`sha256(s) === h`), and check the seed.
- **Hidden information.** Both players can read the whole match, including the seed material once both have revealed. A modified client therefore knows both hands and the deck order. Ancient picks are readable before the opponent picks; they aren't commit-revealed in Phase 0.
- **Presence honesty.** A client can claim to be online or offline whenever it likes. Abandon and FINAL timing trust the presence row; a missing or stale row never helps a claim.
- **Collusion and read floods.**
  - Rules can't stop collusion between two accounts.
  - Rules can't rate-limit reads; the Spark download quota and the 100-connection cap are the real limits.
  - Disputes and voids aren't rate-limited in Phase 0.
- **Lobby presence `at`** is checked only when it is written: an `update({st})` without `at` keeps the old time. Nothing security-relevant reads it.
- **Emulator vs production.** Every behaviour above was verified on the emulator only (CONTRACT §12). The launch smoke test must re-check them on production.

## Changing the rules

1. If the protocol changes, change `contract.ts` and CONTRACT.md first. Bump `PROTOCOL_VERSION` for anything incompatible.
2. Edit `lib/*.mjs`, and add an allow test and a deny test for every new branch.
3. Run `npm run rules:build`, then the suites, then `npm run rules:check`. Commit the sources and `database.rules.json` together.

`params.mjs` refuses to build in two cases, because each needs a new rule branch rather than a new number:

- `CLAIM_WHYS`, `FORFEIT_WHYS` or `VOID_WHYS` change;
- an action type that the rules name (`concede`, `claimTimeout`, `claimAbandon`) disappears.
