# Scape

Scape is a digital card game. This repository holds three parts that ship together:

| Part | Where | Tech |
|---|---|---|
| Website | `src/`, `public/` | Create React App 3 (React 16, Firebase JS v7) |
| Browser game | `bot-demo/` (served at `/bot-demo/`) | Vite 7, TypeScript |
| Desktop app | `bot-demo/electron/` | Electron 35, electron-builder |

Live site: https://scape-fc6ca.web.app (Firebase Hosting, project `scape-fc6ca`).

## Requirements
- Node 24.14.0 (`nvm use` reads `.nvmrc`; Vite 7 needs Node 20.19 or newer) and npm 11. macOS for the release script.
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

## Deploy the website (owner only)
`env -u CI npx --yes firebase-tools@15.38.0 deploy --only hosting --project scape-fc6ca` runs `npm run build:all` first (`predeploy` in `firebase.json`). `./release.sh <x.y.z> --notes <file> --deploy` does the same after a release.

## Release the desktop app
    ./release.sh --check 1.3.2
    ./release.sh 1.3.2 --notes path/to/notes.md
See the header of `release.sh`. New installers are published at https://github.com/skyylersiejko/Scape/releases. Installers up to v1.3.1 stay at https://github.com/skyylersiejko/scape_simple/releases, and the site links there until the first release from this repository.

## History
This repository continues https://github.com/skyylersiejko/scape_simple (archived December 2026) with its full history and tags.
- `master` is v1.3.1 and the default branch.
- `electron` and `updates` hold the v1.1.x to v1.2.1 line; its gameplay features are not on `master`.
- Tags v1.1.6 to v1.2.1 all point at one commit (6abbf2dd): the old release script tagged the `electron` branch while those builds came from `updates`.
- The tag `archive/scape_simple-main` keeps the unrelated first commit of scape_simple's `main` branch.

## Known issues
- Installers are not code-signed or notarized, so macOS Gatekeeper and Windows SmartScreen show warnings. The Mac DMG targets the build machine's architecture (Apple silicon).
- There are no automated tests yet.
