# Scape

Scape is a digital card game. This repository holds three parts that ship together:

| Part | Where | Tech |
|---|---|---|
| Website | `src/`, `public/` | Create React App 3 (React 16) |
| Browser game | `willow/` (served at `/willow/`) | Vite 7, TypeScript |
| Desktop app | `willow/electron/` | Electron 45, electron-builder |

Live site: https://scape-fc6ca.web.app (Firebase Hosting, project `scape-fc6ca`).

## Requirements
- Node 24.14.0 (`nvm use` reads `.nvmrc`) and npm 11. Vite 7 needs Node 20.19+ or 22.12+, and the desktop build needs 22.12+. macOS for the release script.
- The website needs `NODE_OPTIONS=--openssl-legacy-provider` on modern Node; the npm scripts set it.

## Setup
    npm run setup

## Run locally
- Game: `cd willow && npm run dev -- --strictPort`, then open http://localhost:5173/willow/
- Website: run `npm run willow:build` once (the site serves the built game from `public/willow/`), then `npm start` and open http://localhost:3000/. From a script or agent use `CI=true BROWSER=none npm start`.
- Desktop app on the dev server: keep the game dev server running, then `cd willow && npm run electron:dev`. It loads http://localhost:5173/willow/, which is why the game server uses `--strictPort`.
- Desktop app from the production bundle: `cd willow && npm run electron:preview`

## Build
    npm run build:all
Builds the game into `public/willow/`, then the website into `build/`. Build output is not committed. The website's webpack file names include content hashes that depend on the folder the build runs in, so builds from different folders produce the same code under different file names.

If `CI` is set (for example in GitHub Actions), run `env -u CI npm run build:all`: Create React App 3 turns the website's existing lint warnings into errors when `CI` is set.

## Deploy the website (owner only)
`env -u CI npx --yes firebase-tools@15.38.0 deploy --only hosting --project scape-fc6ca` runs `npm run build:live` first (`predeploy` in `firebase.json`): the game with the live project's settings, then the website. `./release.sh <x.y.z> --notes <file> --deploy` does the same after a release. The settings are in `willow/.env.live.local` on the release Mac, a file that git ignores (`VITE_FB_MODE=live`, `VITE_FB_PROJECT_ID=scape-fc6ca`, `VITE_FB_API_KEY`, `VITE_FB_AUTH_DOMAIN`, `VITE_FB_DATABASE_URL`, `VITE_FB_APP_ID`, from the project's web app in the Firebase console); without it a live build stops before it starts (`willow/tools/live.ts`). Every other build names no real project and goes online, if at all, only against the emulators.

**Never run a bare `firebase deploy`.** `firebase.json` also has a `database` block (`database.rules.json`, the multiplayer rules), so a deploy without `--only hosting` would replace the production database rules. Those rules go live as a separate step that the owner approves (`docs/multiplayer/OPERATIONS.md`).

## Release the desktop app
    ./release.sh --check 1.3.2
    ./release.sh 1.3.2 --notes ~/scape-release-notes-1.3.2.md
Keep the notes file outside the checkout: an untracked file inside it fails the script's clean-tree check. If a step fails, the script prints the commands that undo or finish the release. See the header of `release.sh`. New installers are published at https://github.com/skyylersiejko/Scape/releases. Installers up to v1.3.1 stay at https://github.com/skyylersiejko/scape_simple/releases.

## Updates of the desktop app
From v1.5.2 on the installed app brings itself up to date; an older one has to be downloaded once more. `willow/electron/updates.cjs` looks at the newest release of this repository 1.5 seconds after the start and then every four hours, downloads it with electron-updater, and tells the page how far it is. The page (`willow/src/ui/UpdateBar.ts`) shows a bar on the start screen and in the lobby, and restarts the app after ten seconds' notice, never out of a game or a search. While a window is open or something isn't finished (a message that wasn't sent, a card back that wasn't saved) it waits, and the player can press "Restart now". After "Later" the new version is installed when the app closes.

- **A published release reaches every player within hours, without a press.** What it needs on the servers (rules, `/config`) has to be live before you answer the script's question with y. To stop a bad one: `gh release edit v1.5.2 --repo skyylersiejko/Scape --prerelease` hides it from every app that doesn't have it yet. The others get away from it only with a newer version: no app goes back to an older one.
- **The files.** The apps read `latest-mac.yml` and then `Scape-<version>-mac.zip`, or `latest.yml` and then the Windows installer. With the `.blockmap` of the version they have, they fetch only what has changed, so leave the files of old releases where they are. `release.sh` uploads all seven files and stops when one is missing or doesn't fit.
- **The certificate.** A Mac takes an update only if its certificate is of the same Apple team as that of the app that is there (`willow/build/mac-requirements.txt`): a renewed one will do, and so will a Developer ID of that team. `release.sh` refuses any other build before anything leaves the Mac. With several certificates in the keychain `CSC_NAME` says which one electron-builder takes (`CSC_NAME="..." ./release.sh ...`). If the team has to change, Mac players download that one version by hand. The app's id (`appId` in `willow/package.json`) stays as it is, old name and all: an installed app looks in the update for an app of its own id, and `release.sh` refuses any other.
- **When it doesn't come:** `updates.log` in the app's data (`~/Library/Application Support/Scape`, `%APPDATA%\Scape`) says why; it holds no name and no address. A Mac app that is started from its disk image, or from the folder it was downloaded to, can't be replaced there: its start screen says so and names the Applications folder. Neither can one in an Applications folder that its user may not write to.
- **On Windows** an update that is installed as the app closes works for some 10 to 20 seconds without a window. If the computer is shut down just then, the game can be gone, and its player downloads it again. After the ten seconds' notice the installer is in sight, and Windows waits for it.
- `npm run electron:dev` and `electron:preview` have no updater. An app built with `npm run electron:build` has it, and replaces itself with the newest release if that is newer.
- `.github/workflows/windows-update-check.yml` tries it on real Windows, for a pull request that touches the updater or by hand. It publishes nothing.

## Tests
From `willow/`:

| Command | What it runs |
|---|---|
| `npm test` | The rules of the game, the online code and the screens, without a browser and without a server |
| `npm run typecheck` | The types of the game, its tests and its tools |
| `npm run golden:check` | A whole game against Willow in Chrome, compared with the recorded one |
| `node tools/willow/arena.mjs` | How good Willow is: hundreds of games against four other players, at the level Strong or Normal (see the head of the file) |
| `npm run rules:check` | Whether `database.rules.json` is what its generator makes |

The suites in real browsers and those on the emulators are described in `willow/test/e2e/README.md` and `willow/tools/rules/README.md`.

## Multiplayer operations (owner)
The owner's manual is `docs/multiplayer/OPERATIONS.md`: the weekly check, pruning, the switches, the disputes. From `willow/`:

| Command | What it does |
|---|---|
| `npm run prune` | Says which old matches the prune would delete on the emulator; `--apply` deletes (OPERATIONS.md, "Pruning old matches") |
| `npm run budget` | The month's download and storage at 20, 50 and 100 players online, from `tools/budget/measured.json` |
| `npm run budget:probe` | The byte probe: real Chrome on the emulators with the production rules counts what the lobby, chat, matches, a ranked result and the page cost (about 10 minutes; needs the emulators; writes `test-results/budget/bytes.json`) |

## History
This repository continues https://github.com/skyylersiejko/scape_simple (archived December 2026) with its full history and tags.
- `master` is the default branch; it began here with v1.3.1.
- `electron` and `updates` hold the v1.1.x to v1.2.1 line; its gameplay features are not on `master`.
- Tags v1.1.6 to v1.2.1 all point at one commit (6abbf2dd): the old release script tagged the `electron` branch while those builds came from `updates`.
- The tag `archive/scape_simple-main` keeps the unrelated first commit of scape_simple's `main` branch.

## Known issues
- The installers are not notarized. The Mac app carries only the build Mac's Apple Development signature (not a Developer ID), so macOS Gatekeeper warns. The Windows installer is unsigned, so Windows SmartScreen warns. The Mac DMG targets the build machine's architecture (Apple silicon).
