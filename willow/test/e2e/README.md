# End-to-end tests

Browser tests for willow, driven through `playwright-core` and the installed
Google Chrome (`channel: 'chrome'`; nothing is downloaded). The first suite plays
a complete single-player game against Willow and keeps a golden transcript of it,
so that refactors can show that Play vs Willow still behaves exactly as before.

```
test/e2e/
  README.md
  lib/                      reusable harness (servers, Chrome, determinism, clock, console, artefacts)
  lib/harness.e2e.test.ts   the harness's own test: two players, one server
  sp/willow.e2e.test.ts     the Play vs Willow suite, with what that game unlocks
  sp/golden.ts              golden CLI: record | check | play
  sp/golden/willow.json     the golden transcript (committed)
  sp/willow/                scripted player, DOM probe, log recorder, transcript, coverage
  seam/online.e2e.test.ts   online mode on a loopback pair of controllers (no Firebase)
  lobby/                    visual check of the lobby in eight window sizes, with its banner, tabs and columns, and of the match-found banner (fake Matchmaker)
  fb/fb.e2e.ts              Firebase client and app shell checks (a Node script, not a vitest suite)
  mp/                       online, two browsers: natural-end, cheat, stack, abandon, afk, stale-lock
  mp/harness.ts             their shared plumbing; duel.ts plays both sides, replay.ts rebuilds a match
  integrate/                online, two browsers: lobby to match through the app, with the card back that one of them made
  accounts/                 accounts in real browsers, with a second tab
  autopass/                 online, two browsers: auto-pass in whole matches
  clock/                    online, two browsers: a player who stalls, one who has gone, and the time that both pages show
  social/chat/              online, two browsers: the lobby chat and the chat in a match
  social/friends/          online, two browsers: friends, requests, private messages and a block; what 20 friends cost to download
  social/challenge/         online, two browsers: a challenge to a friend up to the match it starts, and what ends one without a match
  social/mod/               online, two browsers and a staff one: E8 (a guest reports, a moderator mutes), staff in the lobby chat, the staff tabs
  ranked-queue/             ranked from the lobby: two accounts, one match, the stakes on both screens
  ranked-result/           ranked results in two browsers: a concede with the ok, the apply and the achievements it unlocks, a cheat disputed with its counters, a sore loser outwaited, a win in the Saturday Cup up to the crown
  reconnect/                online, two browsers: offline in a match, a second tab, a restart, the lobby's covers
  leaderboard/              the board and the staff's Top 100 tab: three placed players, one in placement, a ban and its lifting
  profile/                  the lobby's Profile, Achievements, Skins and Cup tabs as a guest and as an account, with the choice of a picture, a card back and a color bought for it; the SP pill; the profiles after ranked games: an opponent's from a game row, one from the board, nobody, no connection
  cup/                      online, two browsers: how many players are online, and signing up for the Saturday Cup and back; each sees the numbers move
  challenge/                challenges between friends on the real screens, without a server: every state in nine window sizes, the keyboard, a press too early
  board/                    the board of a window with room for it, in set positions: six window sizes and two tablets, the dialogs, the pointer, a window that changes its size
  mobile/                   phones and tablets (E12): every screen on six emulated devices and the touch flows; online, the lobby's tabs and a phone against a tablet
  disputes/                 a ranked cheat judged in the browser (E3 to its end): the dispute, Export debug log, the Disputes tab's replay, the ruling with its rating change
  p1/                       Phase 1 as people play it (E1-E14): the long story in two browsers, what falls between the features (B1-B8), the rare states, Disputes on a tablet
```

## Running

Run from `willow/`. On the shared Mac, put `nice -n 19` in front of each.

| Command | What it does |
| --- | --- |
| `npm run test:e2e:sp` | Play vs Willow end to end in headless Chrome (about 30 s): at the level Normal, compared with the golden, and once against the strong Willow, who thinks in real time and has no golden |
| `npm run test:e2e` | Every e2e suite that needs no emulators (the online ones skip themselves): Willow, the board, the phones and tablets, the lobby and the seam pages, the harness's own two-player test. No script runs the last three alone, so run this one before a merge |
| `npm run test:e2e:mp` | Online, two browsers: the natural-end and cheat suites on production limits, and `stack`: a Cancel cast with one click, and a Grow that brings its Ancient before the card under it resolves, in either player's turn (needs the emulators; see [Online (two browsers)](#online-two-browsers)) |
| `npm run test:e2e:mp:short` | Online, two browsers: the abandon, AFK and stale-lock suites on a `VITE_FB_LIMITS=e2e` build (needs the emulators) |
| `npm run test:e2e:integrate` | Online, two browsers: lobby, matchmaking and the match route through the app, a card back that the other player sees (needs the emulators) |
| `npm run test:e2e:accounts` | Accounts: making one, signing out and in, a second tab, a forgotten password (needs the emulators) |
| `npm run test:e2e:autopass` | Online, two browsers: auto-pass in whole matches, its switch, the clicks it saves (needs the emulators) |
| `npm run test:e2e:clock` | Online, two browsers: moves that lead nowhere gain no time, so the turn goes by without the player who makes them; who never answers loses; the countdown, the rope and the game clocks on both pages against the server's times (needs the emulators) |
| `npm run test:e2e:chat` | Online, two browsers: the lobby chat and the chat in a match (needs the emulators) |
| `npm run test:e2e:ranked` | Ranked from the lobby: two accounts made in the app get one match, each screen with its own stakes; the panel checked and photographed at 1280x800 and 390x844 (needs the emulators) |
| `npm run test:e2e:ranked-result` | Online, two browsers on the short e2e limits: a ranked concede confirmed with the apply, the achievements it unlocks and their notice, a cheat disputed with its record and counters, a sore loser outwaited until the apply; a win while the Saturday Cup is on: its points in the result, the badges, the table, and the crown once the cup is over (needs the emulators) |
| `npm run test:e2e:reconnect` | Online, two browsers: 10 s offline in a match, a second tab that takes the match over, the waiting match after a restart, the lobby's covers; screenshots at 1280x800 and 390x844 (needs the emulators) |
| `npm run test:e2e:leaderboard` | The leaderboard and the Top 100 tab in one browser: places and the own row, a full board, the warnings, a ranked ban and its lifting; checked and photographed at 1280x800 and 390x844 (needs the emulators) |
| `npm run test:e2e:friends` | Online, two browsers: a request, accepted; online status; private messages; a block; checked and photographed at 1280x800 and 390x844 (needs the emulators) |
| `npm run test:e2e:challenge` | Online, two browsers, by the buttons: the key beside "Friends" in the list of who is online, the popup with its call, the yes, the match it starts and what that counts for; a no, a challenge taken back, no challenge during a search; two friends who press at once; a friend in a game against Willow, and a challenger in one (needs the emulators) |
| `npm run test:e2e:challenge:look` | Challenges on the real screens without a server (`challenge/harness.ts`): the key beside "Friends" in twelve window sizes, every state of a challenge in nine, a press that comes too early or twice, the keyboard, the clock over Willow's board; a picture each in test-results/challenge/ |
| `npm run test:e2e:mod` | Online: a guest reports an account's text in a match and the account after it; a moderator mutes it from Reports; its lobby chat says "muted until …"; an admin deletes and mutes in the lobby chat, sets a switch, writes a piece of news that the lobby shows, reads the Log; the role taken away; checked and photographed at 1280x800 and 390x844 (needs the emulators) |
| `npm run test:e2e:profile` | The Profile, Achievements, Skins and Cup tabs and the profiles in one browser: a guest's picture, which the others online get and the new account keeps, a guest's achievement and the card back it opens, which go into the account, too, the SP pill and its bonus, your own card, all achievements and the next one, a color bought with the last SP, the next Saturday Cup with its calendar file, the last one's table and one that is on, in seven window sizes, an opponent's, the leaderboard's names, nobody, no connection; checked and photographed at 1280x800 and 390x844 (needs the emulators) |
| `npm run test:e2e:cup` | Online, two browsers: how many players are online, a sign-up for the Saturday Cup that the other one sees, taken back, too soon again, by a game; the box on Play and the Cup tab in every state, checked and photographed in eight window sizes (needs the emulators) |
| `npm run test:e2e:board` | The board of windows from 901x501 px without a server, in set positions (`board/harness.ts`): in six sizes from 1920x1080 down and on two tablets every card is in view, nothing covers it, text has 12 px and buttons can be pressed (`board/look.ts`); the dialogs; every card of a full row under the pointer; no card moves when combat comes; a picture each in test-results/board/; the words of a match's chat in the ritual zone, on twelve sizes from 2560x1440 to a phone on its side (`board/slate.e2e.test.ts`): inside the zone, clear of its cards, nothing moves for them, and gone after a few seconds |
| `npm run test:e2e:mobile` | Phones and tablets without a server: every screen on six emulated devices (no sideways scrolling, 44 px targets, 16 px inputs, 11 px labels, dark words on coloured buttons, one way to the rules with nothing under it, no console error, a picture each in test-results/mobile/), the action sheet's flows; the board of a phone, on eight of them in nine positions: nothing lies on a card or on something else, a finger reaches every button, the hand comes up and goes; the rotate hint, End Turn's place |
| `npm run test:e2e:mobile:online` | Phones and tablets online: every part of the lobby as a guest and the screens it opens; an account's chat, friend and private thread; a match between a phone and a tablet with its chat, notices and result (needs the emulators) |
| `npm run test:e2e:disputes` | Online, two browsers and a staff one on the short e2e limits: a ranked cheat disputed at once, Export debug log after the no contest, the admin's Disputes tab (who waits for a ruling, the replay, the ruling with its rating change), the role taken away; checked and photographed at 1280x800 and 390x844 (needs the emulators) |
| `npm run test:e2e:p1` | Online, real browsers on the production limits: the long story (guests to accounts to two ranked games, one on a phone on its side, with chat, friends, a report and a mute), what falls between the features (B1–B8), the rare states (a final blow, an Imagination win, a block) and the Disputes tab on a tablet; any console warning fails (needs the emulators, about 13 minutes) |
| `npm run golden:check` | Replay the golden's setup once and compare byte for byte; prints the first differences |
| `npm run golden:record` | Play twice, require identical transcripts, then write `sp/golden/willow.json` |
| `node test/e2e/sp/golden.ts play --seed A --seed B` | Play one game per seed and print what each covers (for choosing a seed) |
| `npm run test:e2e:typecheck` | `tsc` over `lib/` and `sp/` (the root `tsconfig.json` covers `src/` only) |

`npx vitest run` (the default config) never starts a browser. It runs the
harness's pure unit tests (`test/e2e/**/*.unit.test.ts`) as the `e2e-helpers`
project, next to the game's own `unit` project. Browser suites use their own
config, `lib/vitest.e2e.config.ts`, which starts one game server for the run
(`lib/globalSetup.ts`) and hands its URL to tests as `inject('e2eBaseURL')`.

Requirements: Google Chrome installed, and a Node that strips TypeScript types
by default (22.18+ or 23.6+; this Mac has 24), because the golden CLI runs as
plain `node test/e2e/sp/golden.ts`.

### Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `E2E_PORT` | `5220` | Port of the server the harness starts (strict: fails if taken). Each suite uses its own range; the harness's is 5220-5229. |
| `E2E_HOST` | `127.0.0.1` | Interface the server binds. |
| `E2E_SERVER` | `dev` | `dev`: Vite dev server in-process (no HMR, no watcher). `dist`: `vite build` into `.e2e-dist/<E2E_DIST_NAME>`, served with `vite preview`. Never builds into `dist/`, `public/willow` or `build/`. |
| `E2E_DIST_NAME` | `e2e` | Folder under `.e2e-dist/` for `dist`. |
| `E2E_VITE_MODE` | Vite's default | Vite `--mode` for the server. `emulator` loads `.env.emulator`, which points the app at the local Firebase emulators (the online suites). |
| `E2E_BASE_URL` | unset | Use an already running server, e.g. `http://127.0.0.1:5220/willow/`. `E2E_PORT` and `E2E_SERVER` are then ignored and nothing is stopped. |
| `E2E_HEADED` | unset | `1` shows the browser window (debugging only). |
| `E2E_SEED` | unset | Seed for `golden.ts record` / `play` when `--seed` is not given. |
| `GOLDEN_FILE` | `test/e2e/sp/golden/willow.json` | Golden file for `golden.ts` (absolute, or relative to `willow/`). Same as `--file`. |
| `E2E_MP_PROJECT`, `E2E_MP_SHORT_PROJECT`, `E2E_INTEGRATE_PROJECT`, `E2E_ACCOUNTS_PROJECT`, `E2E_AUTOPASS_PROJECT`, `E2E_WINDOW_PROJECT`, `E2E_CHAT_PROJECT`, `E2E_RANKED_PROJECT`, `E2E_RECONNECT_PROJECT`, `E2E_LEADERBOARD_PROJECT`, `E2E_FRIENDS_PROJECT`, `E2E_CHALLENGE_PROJECT`, `E2E_PROFILE_PROJECT`, `E2E_CUP_PROJECT`, `E2E_RANKED_RESULT_PROJECT`, `E2E_MOD_PROJECT`, `E2E_MOBILE_PROJECT`, `E2E_DISPUTES_PROJECT`, `E2E_P1_PROJECT` | see [Online (two browsers)](#online-two-browsers) | The project, and so the database namespace, of each online script. |

Example: `E2E_PORT=5224 E2E_SERVER=dist E2E_DIST_NAME=check nice -n 19 npm run golden:check`.

### Online (two browsers)

The online suites play the real app (dev server in emulator mode, `.env.emulator`) in
one Chrome context per player, against the local Firebase emulators: Auth on
127.0.0.1:9199 and the Realtime Database on 127.0.0.1:9100. Start the emulators first;
the scripts never start or restart them. The browsers find the emulators through
`.env.emulator`'s `VITE_FB_*` values; the suites' owner access goes through
`FIREBASE_DATABASE_EMULATOR_HOST` (the integrate suite also reads
`FIREBASE_AUTH_EMULATOR_HOST`), which defaults to the same host, so leave those unset.
Each suite loads its rules into its project's namespace, clears it before and after,
and leaves open rules there.

A suite runs only when the run sets its project and `E2E_VITE_MODE=emulator` (the mp
suites also check `VITE_FB_LIMITS`) and skips itself otherwise, so a plain
`npm run test:e2e` skips all of them. The limits are compiled into the app
(`src/net/limits.ts`) and must match the rules the suite loads, so each build has its
own script:

| Command | Suites | Project: variable (default) | Limits (app and rules) | Port |
| --- | --- | --- | --- | --- |
| `npm run test:e2e:mp` | `mp/natural-end`, `mp/cheat`, `mp/stack` | `E2E_MP_PROJECT` (`demo-scape-e2e`) | production (`database.rules.json`) | 5330 |
| `npm run test:e2e:mp:short` | `mp/abandon`, `mp/afk`, `mp/stale-lock` | `E2E_MP_SHORT_PROJECT` (`demo-scape-e2e-short`) | `VITE_FB_LIMITS=e2e`: `E2E_LIMITS`, rules built from them | 5333 |
| `npm run test:e2e:integrate` | `integrate/` | `E2E_INTEGRATE_PROJECT` (`demo-scape-integrate`) | production (`VITE_FB_LIMITS` set empty) | 5342 |
| `npm run test:e2e:accounts` | `accounts/` | `E2E_ACCOUNTS_PROJECT` (`demo-scape-accounts-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5600 |
| `npm run test:e2e:autopass` | `autopass/` | `E2E_AUTOPASS_PROJECT` (`demo-scape-autopass-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5630 |
| `npm run test:e2e:clock` | `clock/` | `E2E_CLOCK_PROJECT` (`demo-scape-e2e-clock`) | `VITE_FB_LIMITS=e2e`: `E2E_LIMITS`, rules built from them | 5670 |
| `npm run test:e2e:chat` | `social/chat/` | `E2E_CHAT_PROJECT` (`demo-scape-chat-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5610 |
| `npm run test:e2e:ranked` | `ranked-queue/` | `E2E_RANKED_PROJECT` (`demo-scape-ranked-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5650 |
| `npm run test:e2e:ranked-result` | `ranked-result/` | `E2E_RANKED_RESULT_PROJECT` (`demo-scape-ranked-result-e2e`) | `e2e` (short limits) | 5660 |
| `npm run test:e2e:reconnect` | `reconnect/` | `E2E_RECONNECT_PROJECT` (`demo-scape-reconnect-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5620 |
| `npm run test:e2e:leaderboard` | `leaderboard/` | `E2E_LEADERBOARD_PROJECT` (`demo-scape-leaderboard-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5680 |
| `npm run test:e2e:friends` | `social/friends/` | `E2E_FRIENDS_PROJECT` (`demo-scape-friends-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5690 |
| `npm run test:e2e:challenge` | `social/challenge/` | `E2E_CHALLENGE_PROJECT` (`demo-scape-challenge-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5780 |
| `npm run test:e2e:mod` | `social/mod/` | `E2E_MOD_PROJECT` (`demo-scape-mod-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5700 |
| `npm run test:e2e:profile` | `profile/` | `E2E_PROFILE_PROJECT` (`demo-scape-profile-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5720 |
| `npm run test:e2e:cup` | `cup/` | `E2E_CUP_PROJECT` (`demo-scape-cup-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5770 |
| `npm run test:e2e:mobile:online` | `mobile/online.e2e.test.ts` | `E2E_MOBILE_PROJECT` (`demo-scape-mobile-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5731 |
| `npm run test:e2e:disputes` | `disputes/` | `E2E_DISPUTES_PROJECT` (`demo-scape-disputes-e2e`) | `e2e` (short limits) | 5710 |
| `npm run test:e2e:p1` | `p1/` | `E2E_P1_PROJECT` (`demo-scape-p1-e2e`) | production (`VITE_FB_LIMITS` set empty) | 5760 |

`E2E_PORT` picks another port. The project variables pick another project, and so
another namespace: the script passes the project to the app as `VITE_FB_PROJECT_ID`,
and the suites read the same variable. A project must match
`^demo-scape-[a-z0-9-]{1,34}$`, or the suites refuse to load. Unset or empty means the
default. Every suite clears its namespace, so runners that share the emulator each use
their own projects and ports, e.g.

```sh
E2E_MP_PROJECT=demo-scape-integrate-e2e E2E_PORT=5346 nice -n 19 npm run test:e2e:mp
```

Auto-pass is on in every online match, so a window in which a player can do nothing lasts
0.8 s. A suite that needs such a window to stay open sets
`localStorage['scape.autopass.v1'] = '{"on":false,"explained":true}'` before the page loads.

Two runs in one project clear each other's data. Run your scripts one at a time: the
shared emulator can drop a namespace when many connections write at once.

## What a run controls

Every game runs in a new browser context, prepared before any page loads
(`lib/browser.ts`, `newE2EContext`):

- **Fresh storage.** An empty context, so localStorage is empty.
- **Seeded randomness** (`lib/determinism.ts`). An init script replaces
  `Math.random`, `crypto.getRandomValues` and `crypto.randomUUID` before the
  app's code runs. Each API gets its own sfc32 stream, seeded with cyrb128 of
  the master seed and the API's name, so moving a caller from one API to another
  (the `rng` change) does not shift what the other APIs return. The page exposes
  `window.__e2eDeterminism` (seed and call counts). The streams are pinned in
  `determinism.unit.test.ts`; changing them means bumping `DETERMINISM_VERSION`
  and re-recording. Any API can be left alone (`stubs` / `determinism: false`).
- **A paused fake clock** (`lib/clock.ts`). Playwright's clock is installed at
  2026-01-01T00:00:00Z and paused one second later, before navigation. Nothing
  time-based (`Date.now`, timers, `requestAnimationFrame`, `performance.now`)
  moves until the test calls `advance(ms)`, which fires due timers in order.
  The Willow driver advances in 100 ms steps, and 100 ms after each action, so
  Willow's thinking delays, the turn popups and the 30 s turn timeouts happen
  at the same virtual times on every run, however busy the machine is.
- **A fixed page.** Viewport 1440x900 at device scale 1, locale en-US,
  timezone UTC, service workers blocked.
- **A hermetic network.** Only loopback hosts are served. `fonts.googleapis.com`
  (the game's stylesheet imports two typefaces from it) gets an empty
  stylesheet; any other host is aborted, which shows up as a `requestfailed`
  console problem and fails the run.

## The Play vs Willow suite

`sp/willow.e2e.test.ts` plays one game at the level Normal and checks it five
ways: the start screen and the five Ancients; a full game to a natural end
(`WINS!` or `FINAL BLOW` in the log) within the turn limit; Return to Lobby back
to the start screen; no unexpected console output; and the golden transcript.
So the golden also says that Normal is Willow as she always was. A second game,
against the strong Willow, is played to its end: she thinks in her worker, and
nothing unexpected is on the console.

The game is played by `sp/willow/driver.ts` (`runWillowGame`): start screen,
Start (or a "Play vs Willow" button, if one appears), the Ancient (Nest of Swarm
by default), then a loop that reads the screen, asks the scripted player for
its next input, clicks it and advances the clock. The scripted player
(`sp/willow/policy.ts`, `POLICY_VERSION`) decides only from what the screen
shows and is written to reach every part of the game: the
Ancient, landscapes, Spike/Ignite with targets, Grow and the new-Ancient choice,
Cancel on Willow's spells, the Wasp payment, attacks, blocks (survivors, even
trades, chump blocks when the attack is lethal), the damage choice, and
sacrificing a landscape. The driver gives up with a clear error after 80 turns
or two minutes of virtual time without any change on screen.

Clicks go through `lib/input.ts` (`clickVisible`): the game's action bar
overlaps the middle of the being row, so it clicks the first point of an element
that is not covered, as a person would.

### The transcript

`sp/willow/transcript.ts` defines it. It is read from the DOM only, never from
game state:

- `meta`: the setup to replay (format, seed and stubs, clock start, step sizes,
  policy version, Ancient, turn limit);
- `start` / `after`: the start screen before and after the game (its button's
  text);
- `turns[]`: per turn as shown on screen, who plays, the virtual time it
  started, the phase, both sides (Will-Power, hand, deck, landscapes and how
  many are exhausted, beings by name with their flags, graveyard, Ancient; your
  hand by name), the scripted player's inputs, and the game-log lines of that
  turn;
- `end`: the game-over overlay and both sides at the end.

The game shows only the last six log lines. `sp/willow/log.ts` records the log
window of every render with a MutationObserver and stitches the windows back
into the whole log. Log lines are normalised: the player's uid becomes `YOU`,
Willow's becomes `WILLOW`, and card or stack ids become `#1`, `#2`, ... in order
of first appearance (`LineNormalizer`). Ids are recognised by their known
formats (`c<n>`, and `ci_<uuid>` and `ci_<ms>_<base36>` from before) and,
whatever their format, when they were seen on screen as a card's `data-id`.

### Fields the golden ignores

The state holds more than the game as a player knows it: the reducer's
bookkeeping and the engine's randomness. A change there is no change of
behaviour, so `IGNORED_STATE_FIELDS` in `sp/willow/transcript.ts` names what the
golden never compares:

| Field | Why |
| --- | --- |
| `seq`, `started`, `deadline`, `timeouts`, `endReason` | reducer bookkeeping (`timeouts` only after a timeout claim) |
| `pendingRitualPopup` | the reducer clears it before every action |
| `rng`, `nextId` | RNG state and the card-id counter (rng) |

Because the transcript is a projection of the screen, none of these is ever
recorded, and card and stack ids compare by order of first appearance, never by
value. `projectionViolations` finds any of these names used as a key, or a raw
card id; the driver throws when a transcript has one, and
`transcript.unit.test.ts` checks the committed golden with it.

### The golden

`sp/golden/willow.json` is the transcript of the game played with seed
`scape-e2e-36`: a victory in 9 turns, 87 player inputs, 85 log lines, 63.9 s
of game time. `golden:check` replays its `meta`, so the check needs no
arguments. On a difference it prints the first differing JSON paths and writes
`test-results/golden/willow.actual.json` and `willow.expected.json` for a full
diff. It refuses a golden written by another `TRANSCRIPT_FORMAT`,
`POLICY_VERSION` or `DETERMINISM_VERSION`.

`sp/willow/coverage.ts` measures what a game exercises (17 features: each
spell, the new-Ancient choice, Cancel, Wasp, blocks, both damage choices,
sacrifice, single and all-out attacks, the Ancient, a spell at Willow, Willow's
spells and Cancels, rituals). Seed `scape-e2e-36` covers 12. The golden's unit
test fails if a golden covers fewer than half.

### Re-recording

Re-record when the game is meant to behave differently, for example after the
rng change: the engine then draws from a state-carried sfc32 seeded from
`crypto.getRandomValues`. The harness seeds that API too, so the game stays
deterministic, but the same seed plays a different game.

1. `npm run golden:check` shows the difference (expected).
2. `npm run golden:record` plays the golden's own seed twice and writes the
   golden only if both runs agree. It prints the coverage.
3. If the coverage drops below half (9 of 17), choose another seed:
   `node test/e2e/sp/golden.ts play --seed scape-e2e-1 --seed scape-e2e-2 ...`
   prints the result and coverage of each, then
   `npm run golden:record -- --seed <best>`.
4. `npm run golden:check` twice, `npx vitest run`, and commit
   `sp/golden/willow.json` with a message that says why it changed.

To try the production build instead of the dev server, add
`E2E_SERVER=dist`; both give the same transcript.

When changing the transcript's shape, the scripted player or the injected
randomness, bump `TRANSCRIPT_FORMAT`, `POLICY_VERSION` or `DETERMINISM_VERSION`
and re-record.

## Using the harness in a new suite

Name browser suites `*.e2e.test.ts` under `test/e2e/` (e.g. `test/e2e/mp/`) and
pure helper tests `*.unit.test.ts`. Add new folders to `lib/tsconfig.json`'s
`include`.

| Module | Exports |
| --- | --- |
| `lib/server.ts` | `startServer({ mode, port, host, distName, viteMode, readyTimeoutMs })` and `startServerFromEnv()` return `{ url, origin, kind, close() }`; `waitForHttpOk(url)` |
| `lib/env.ts` | `readE2EEnv()`, `DEFAULT_E2E_PORT` |
| `lib/browser.ts` | `launchChrome({ headless })`; `newE2EContext(browser, { determinism, clock, network, viewport })` returns `{ context, determinism, clockStart, advance(ms), newPage(label), close() }`; `newPage` returns `{ page, console }` |
| `lib/determinism.ts` | `installDeterminism`, `resolveDeterminism`, `DEFAULT_SEED`, `DETERMINISM_VERSION` |
| `lib/clock.ts` | `installPausedClock(context, start)`, `advance(context, ms)`, `DEFAULT_CLOCK_START` |
| `lib/console.ts` | `ConsoleCapture` (`entries`, `problems()`, `unexpected(rules)`), `assertNoUnexpectedConsole(captures, rules)`, `KNOWN_PREEXISTING`, `formatEntry` |
| `lib/artifacts.ts` | `saveFailureArtifacts(page, name, { console, json, error })` (screenshot, DOM, console, JSON, error into `test-results/<name>/`), `resultsDir(name)` |
| `lib/input.ts` | `clickVisible(locator, { button, timeout })` |
| `lib/cups.ts` | `cupFrom(from)` and `cupTable(k, at, more)`: a Saturday Cup around the moment of the run, and the rows of one that was played |
| `lib/paths.ts` | `GAME_DIR`, `TEST_RESULTS_DIR`, `E2E_DIST_DIR`, `VITE_CONFIG_FILE` |

Two players against the same server, one browser, two isolated contexts
(`lib/harness.e2e.test.ts` is a working version that checks the isolation):

```ts
import { inject, it } from 'vitest';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import { DEFAULT_CLOCK_START } from '../lib/clock.ts';
import { assertNoUnexpectedConsole } from '../lib/console.ts';
import { saveFailureArtifacts } from '../lib/artifacts.ts';

it('two players', async () => {
  const browser = await launchChrome();
  try {
    const alice = await newE2EContext(browser, { determinism: { seed: 'mp-alice' }, clock: { start: DEFAULT_CLOCK_START } });
    const bob = await newE2EContext(browser, { determinism: { seed: 'mp-bob' }, clock: { start: DEFAULT_CLOCK_START + 60_000 } });
    const a = await alice.newPage('alice');
    const b = await bob.newPage('bob');
    try {
      await a.page.goto(inject('e2eBaseURL'));
      await b.page.goto(inject('e2eBaseURL'));
      // ... act, then move both clocks
      await alice.advance(100);
      await bob.advance(100);
      assertNoUnexpectedConsole([a.console, b.console]);
    } catch (e) {
      await saveFailureArtifacts(a.page, 'mp-alice', { console: a.console, error: e });
      await saveFailureArtifacts(b.page, 'mp-bob', { console: b.console, error: e });
      throw e;
    }
  } finally {
    await browser.close();
  }
});
```

Things to know:

- Each context has its own clock; advance both. Code that waits on real I/O
  (a Firebase emulator, websockets) may be simpler with `clock: false`, or with
  regular `advance` calls while waiting.
- Two contexts with the same seed and clock start produce the same "random"
  values and the same `Date.now()`, so the same `guest_<ms>` uid and the same
  UUIDs. Give each player its own seed and clock start, as above.
- The network filter allows loopback only. If the emulators listen elsewhere,
  pass `network: { allowHosts: [...] }`.
- Close every browser and server you start (`finally`); `server.close()` and
  `context.close()` are safe to call twice.

## Console output that fails a run

`ConsoleCapture` records everything a page reports. Problems are
`console.error`, `console.warning`, `console.assert`, uncaught page errors,
failed requests and HTTP statuses of 400 or more. The quiet types (`log`,
`info`, `debug`, ...) are recorded but never fail a run; in dev mode the Vite
client logs `[vite] connecting...` and `[vite] connected.` at debug level.

The allowlist of known pre-existing problems, `KNOWN_PREEXISTING` in
`lib/console.ts`, is empty: on `p0/base`, the 60 seeded games swept while
choosing the golden's seed (dev server) and the golden game on the production
build logged no warning, error, page error or failed request. To accept a new one, add a rule with an `id`, a `why` and the
narrowest `text` (and `url`) pattern that matches it, or pass a suite's own
rules to `assertNoUnexpectedConsole`.

## Failure artefacts

A failing run writes to `test-results/<name>/`: `screenshot.png` (full page),
`page.html`, `console.txt`, `transcript.json` (with `partialLog`, the log so far),
`flow.json` and `error.txt`. `test-results/golden/` holds the actual and
expected transcripts of a failed check, and `play` outputs. `test-results/`,
`.e2e-dist/` and `.vitest-cache/` are build and test output.
