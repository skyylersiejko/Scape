# Scape

Scape is a digital card game. This repository holds three parts that ship together:

| Part | Where | Tech |
|---|---|---|
| Website | `src/`, `public/` | Create React App 3 (React 16) |
| Browser game | `bot-demo/` (served at `/bot-demo/`) | Vite 7, TypeScript |
| Desktop app | `bot-demo/electron/` | Electron 45, electron-builder |

Live site: https://scape-fc6ca.web.app (Firebase Hosting, project `scape-fc6ca`).

## Requirements
- Node 24.14.0 (`nvm use` reads `.nvmrc`) and npm 11. Vite 7 needs Node 20.19+ or 22.12+, and the desktop build needs 22.12+. macOS for the release script.
- The website needs `NODE_OPTIONS=--openssl-legacy-provider` on modern Node; the npm scripts set it.

## Setup
    npm run setup

## Run locally
- Game: `cd bot-demo && npm run dev -- --strictPort`, then open http://localhost:5173/bot-demo/
- Website: run `npm run bot-demo:build` once (the site serves the built game from `public/bot-demo/`), then `npm start` and open http://localhost:3000/. From a script or agent use `CI=true BROWSER=none npm start`.
- Desktop app on the dev server: keep the game dev server running, then `cd bot-demo && npm run electron:dev`. It loads http://localhost:5173/bot-demo/, which is why the game server uses `--strictPort`.
- Desktop app from the production bundle: `cd bot-demo && npm run electron:preview`

## Build
    npm run build:all
Builds the game into `public/bot-demo/`, then the website into `build/`. Build output is not committed. The website's webpack file names include content hashes that depend on the folder the build runs in, so builds from different folders produce the same code under different file names.

If `CI` is set (for example in GitHub Actions), run `env -u CI npm run build:all`: Create React App 3 turns the website's existing lint warnings into errors when `CI` is set.

## Deploy the website (owner only)
`env -u CI npx --yes firebase-tools@15.38.0 deploy --only hosting --project scape-fc6ca` runs `npm run build:live` first (`predeploy` in `firebase.json`): the game with the live project's settings, then the website. `./release.sh <x.y.z> --notes <file> --deploy` does the same after a release. The settings are in `bot-demo/.env.live.local` on the release Mac, a file that git ignores (`VITE_FB_MODE=live`, `VITE_FB_PROJECT_ID=scape-fc6ca`, `VITE_FB_API_KEY`, `VITE_FB_AUTH_DOMAIN`, `VITE_FB_DATABASE_URL`, `VITE_FB_APP_ID`, from the project's web app in the Firebase console); without it a live build stops before it starts (`bot-demo/tools/live.ts`). Every other build names no real project and goes online, if at all, only against the emulators.

**Never run a bare `firebase deploy`.** `firebase.json` also has a `database` block (`database.rules.json`, the multiplayer rules), so a deploy without `--only hosting` would replace the production database rules. Those rules go live only at launch, as a separate step the owner approves.

## Release the desktop app
    ./release.sh --check 1.3.2
    ./release.sh 1.3.2 --notes ~/scape-release-notes-1.3.2.md
Keep the notes file outside the checkout: an untracked file inside it fails the script's clean-tree check. If a step fails, the script prints the commands that undo or finish the release. See the header of `release.sh`. New installers are published at https://github.com/skyylersiejko/Scape/releases. Installers up to v1.3.1 stay at https://github.com/skyylersiejko/scape_simple/releases, and the site links there until the first release from this repository.

## Tests
From `bot-demo/`:

| Command | What it runs |
|---|---|
| `npm test` | The rules of the game, the online code and the screens, without a browser and without a server |
| `npm run typecheck` | The types of the game, its tests and its tools |
| `npm run golden:check` | A whole game against Willow in Chrome, compared with the recorded one |
| `npm run rules:check` | Whether `database.rules.json` is what its generator makes |

The suites in real browsers and those on the emulators are described in `bot-demo/test/e2e/README.md` and `bot-demo/tools/rules/README.md`.

## Multiplayer operations (owner)
The owner's manual is `docs/multiplayer/OPERATIONS.md`: the weekly check, pruning, the switches, the disputes. From `bot-demo/`:

| Command | What it does |
|---|---|
| `npm run prune` | Says which old matches the prune would delete on the emulator; `--apply` deletes (OPERATIONS.md, "Pruning old matches") |
| `npm run budget` | The month's download and storage at 20, 50 and 100 players online, from `tools/budget/measured.json` |
| `npm run budget:probe` | The byte probe: real Chrome on the emulators with the production rules counts what the lobby, chat, matches, a ranked result and the page cost (about 10 minutes; needs the emulators; writes `test-results/budget/bytes.json`) |

## History
This repository continues https://github.com/skyylersiejko/scape_simple (archived December 2026) with its full history and tags.
- `master` is v1.3.1 and the default branch.
- `electron` and `updates` hold the v1.1.x to v1.2.1 line; its gameplay features are not on `master`.
- Tags v1.1.6 to v1.2.1 all point at one commit (6abbf2dd): the old release script tagged the `electron` branch while those builds came from `updates`.
- The tag `archive/scape_simple-main` keeps the unrelated first commit of scape_simple's `main` branch.

## Known issues
- The installers are not notarized. The Mac app carries only the build Mac's Apple Development signature (not a Developer ID), so macOS Gatekeeper warns. The Windows installer is unsigned, so Windows SmartScreen warns. The Mac DMG targets the build machine's architecture (Apple silicon).
