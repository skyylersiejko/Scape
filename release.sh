#!/bin/zsh
# Release Scape from master to github.com/skyylersiejko/Scape.
#
#   ./release.sh --check <x.y.z>                    preflight only; changes nothing but a git fetch
#   ./release.sh <x.y.z> --notes <file> [--deploy]  full release
#
# Keep the notes file outside the checkout: an untracked file inside it fails the clean-tree check.
#
# Flow: preflight -> bump the version in package.json, willow/package.json, Main.js and
# PlayPromo.js (INSTALLER_VERSION; RELEASE_BASE switches from scape_simple to Scape on the
# first release) -> build game, website and installers with the live project's settings
# (willow/.env.live.local, which git ignores; without it no release) -> commit only those files -> annotated
# tag -> push master and tag together -> draft release with the installers and what the installed
# apps update themselves with -> size check -> publish after a y/N prompt -> download check ->
# website deploy only with --deploy.
# If a step fails, the script prints the commands that undo or finish the release from there.
# The installers are not notarized. The Mac app carries only the build Mac's Apple Development
# signature (not Developer ID), and the Windows installer is unsigned. Before the commit it is
# checked that the installed apps will take the new one as their update: on a Mac they do only
# while the certificate is of the same Apple team (willow/tools/electron/check-update.mjs).
# With a new PROTOCOL_VERSION the servers have to be switched before the release is published and the
# website after it (docs/multiplayer/OPERATIONS.md): the script says so, and takes no --deploy then.
# What it compares with is the latest release on GitHub, which is what the players have. The last tag
# can be one that was never published.
set -euo pipefail

REPO="skyylersiejko/Scape"
BRANCH="master"
FIREBASE_PROJECT="scape-fc6ca"
FIREBASE_TOOLS_VERSION="15.38.0"
ROOT_DIR="${0:A:h}"
GAME_DIR="$ROOT_DIR/willow"
PROMO_FILE="src/components/PlayPromo/PlayPromo.js"
MAIN_FILE="src/components/Main/Main.js"
LIVE_SETTINGS="willow/.env.live.local"
VERSION_FILES=(package.json package-lock.json willow/package.json willow/package-lock.json "$MAIN_FILE" "$PROMO_FILE")

die() { print -u2 -- "release.sh: $*"; exit 1; }
step() { print -- "\n==> $*"; }
count_matches() { grep -c -E -- "$2" "$1" || true; }
replace_once() {
  local file="$1" pattern="$2" replacement="$3"
  [[ "$(count_matches "$file" "$pattern")" == 1 ]] || die "$file: expected exactly one line matching /$pattern/"
  sed -i '' -E "s|$pattern|$replacement|" "$file"
}

# Set when the protocol version is new: where it says what to do then.
SWITCH=""
say_switch() { [[ -z "$SWITCH" ]] || print -- "$1 switch the servers to protocol version $PROTOCOL, steps 3 to 5 of\n$SWITCH.${2:-}"; }

# On a failure, print how to undo or finish the release from the stage it reached.
STAGE=preflight
on_exit() {
  local code=$?
  (( code == 0 )) && return
  case "$STAGE" in
    bumped)
      print -u2 -- "\nStopped before committing. Undo the version bump with:"
      print -u2 -- "  git restore --staged --worktree -- ${VERSION_FILES[*]}" ;;
    tagged)
      print -u2 -- "\nThe release commit and tag v$VERSION exist only on this Mac. Push both with:"
      print -u2 -- "  git push --atomic origin $BRANCH refs/tags/v$VERSION"
      print -u2 -- "or undo them with:"
      print -u2 -- "  git tag -d v$VERSION && git reset --keep HEAD~1" ;;
    pushed)
      print -u2 -- "\nv$VERSION is pushed, and its tag cannot be moved. Finish the release by hand:"
      print -u2 -- "  gh release view v$VERSION --repo $REPO >/dev/null 2>&1 || gh release create v$VERSION --repo $REPO --verify-tag --draft --title \"Scape v$VERSION\" --notes-file \"$NOTES\""
      print -u2 -r -- "  gh release upload v$VERSION ${(@qq)FILES} --repo $REPO --clobber"
      say_switch "But then, before the last command:" >&2
      print -u2 -- "  gh release edit v$VERSION --repo $REPO --draft=false"
      print -u2 -- "All ${#FILES} files belong to it: without them the installed apps find no update."
      print -u2 -- "Deploy the website only after the release is published and both downloads work." ;;
    drafted)
      print -u2 -- "\nv$VERSION is a draft release with all its files."
      say_switch "Before you publish it:" >&2
      print -u2 -- "Publish it with:"
      print -u2 -- "  gh release edit v$VERSION --repo $REPO --draft=false"
      print -u2 -- "Deploy the website only after the release is published and both downloads work." ;;
    published)
      print -u2 -- "\nv$VERSION is published. Once both downloads work, deploy the website with:"
      print -u2 -- "  env -u CI npx --yes firebase-tools@$FIREBASE_TOOLS_VERSION deploy --only hosting --project $FIREBASE_PROJECT" ;;
  esac
}
trap on_exit EXIT

CHECK_ONLY=0
DEPLOY=0
VERSION=""
NOTES=""
while (( $# )); do
  case "$1" in
    --check) CHECK_ONLY=1 ;;
    --deploy) DEPLOY=1 ;;
    --notes) (( $# >= 2 )) || die "--notes needs a file"; shift; NOTES="$1" ;;
    -*) die "unknown option: $1" ;;
    *) VERSION="$1" ;;
  esac
  shift
done

print -r -- "$VERSION" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || die "usage: ./release.sh --check <x.y.z> | ./release.sh <x.y.z> --notes <file> [--deploy]"
if [[ -n "$NOTES" ]]; then NOTES="${NOTES:A}"; fi
[[ -z "$NOTES" || "$NOTES" != "$ROOT_DIR"/* ]] || die "keep the notes file outside the checkout: an untracked file there fails the clean-tree check"
cd "$ROOT_DIR"

step "Preflight"
command -v gh >/dev/null || die "gh (GitHub CLI) is not installed"
gh auth status >/dev/null 2>&1 || die "gh is not logged in"
[[ "$(git rev-parse --abbrev-ref HEAD)" == "$BRANCH" ]] || die "not on $BRANCH"
[[ -z "$(git status --porcelain)" ]] || die "working tree is not clean"
git remote get-url origin | grep -Eq "github\.com[:/]${REPO}(\.git)?$" || die "origin is not $REPO"
git fetch --quiet --tags origin "$BRANCH"
[[ "$(git rev-parse HEAD)" == "$(git rev-parse "origin/$BRANCH")" ]] || die "HEAD is not origin/$BRANCH"
CURRENT="$(node -p "require('./willow/package.json').version")"
[[ "$VERSION" != "$CURRENT" && "$(printf '%s\n%s\n' "$CURRENT" "$VERSION" | sort -V | tail -1)" == "$VERSION" ]] || die "version $VERSION must be greater than $CURRENT"
if git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null; then die "tag v$VERSION already exists"; fi
[[ -z "$(git ls-remote --tags origin "refs/tags/v$VERSION")" ]] || die "tag v$VERSION already exists on origin"
for bin in node_modules/.bin/react-scripts willow/node_modules/.bin/tsc willow/node_modules/.bin/vite willow/node_modules/.bin/electron-builder; do
  [[ -x "$bin" ]] || die "missing $bin; run: npm run setup"
done
[[ "$(count_matches "$MAIN_FILE" '> version [0-9]+\.[0-9]+\.[0-9]+<')" == 1 ]] || die "$MAIN_FILE: version label not found exactly once"
[[ "$(count_matches "$PROMO_FILE" '^const INSTALLER_VERSION = "[0-9]+\.[0-9]+\.[0-9]+";$')" == 1 ]] || die "$PROMO_FILE: INSTALLER_VERSION not found exactly once"
[[ "$(count_matches "$PROMO_FILE" 'github\.com/skyylersiejko/(scape_simple|Scape)/releases/download')" == 1 ]] || die "$PROMO_FILE: RELEASE_BASE not found exactly once"
# The game goes online only with the live project's settings; the live builds check them in full (willow/tools/live.ts).
[[ -f "$LIVE_SETTINGS" ]] || die "$LIVE_SETTINGS is missing: without the live project's settings the game has no online play"
[[ "$(count_matches "$LIVE_SETTINGS" "^VITE_FB_PROJECT_ID=$FIREBASE_PROJECT\$")" == 1 ]] || die "$LIVE_SETTINGS is not for $FIREBASE_PROJECT"
# With another protocol version the order matters: a player whose app or page is ahead of the servers, or behind them, can lose a match by it.
protocol_of() { git show "$1:willow/src/net/contract.ts" 2>/dev/null | sed -nE 's/^export const PROTOCOL_VERSION = ([0-9]+);.*/\1/p'; }
PROTOCOL="$(protocol_of HEAD)"
[[ -n "$PROTOCOL" ]] || die "willow/src/net/contract.ts: PROTOCOL_VERSION not found"
LAST="$(gh release view --repo "$REPO" --json tagName --jq .tagName || true)"
print -r -- "$LAST" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || die "GitHub does not say which release of $REPO is its latest"
[[ "$LAST" == "v$CURRENT" ]] || print "v$CURRENT was never published: the players have $LAST"
LAST_PROTOCOL="$(protocol_of "refs/tags/$LAST" || true)"
if [[ "$PROTOCOL" != "$LAST_PROTOCOL" ]]; then
  SWITCH="\"A release with a new protocol version\" in docs/multiplayer/OPERATIONS.md"
  (( ! DEPLOY )) || die "protocol version ${LAST_PROTOCOL:-unknown} -> $PROTOCOL: no --deploy. The website goes live last, by hand: $SWITCH"
  print "Protocol version ${LAST_PROTOCOL:-unknown} -> $PROTOCOL: follow $SWITCH"
fi
print "Preflight OK: v$CURRENT -> v$VERSION from $(git rev-parse --short HEAD)"
if (( CHECK_ONLY )); then exit 0; fi
[[ -n "$NOTES" && -f "$NOTES" ]] || die "pass --notes <file> with the release notes"

step "Bump version $CURRENT -> $VERSION"
STAGE=bumped
npm version "$VERSION" --no-git-tag-version >/dev/null
(cd "$GAME_DIR" && npm version "$VERSION" --no-git-tag-version >/dev/null)
replace_once "$MAIN_FILE" '> version [0-9]+\.[0-9]+\.[0-9]+<' "> version $VERSION<"
replace_once "$PROMO_FILE" '^const INSTALLER_VERSION = "[0-9]+\.[0-9]+\.[0-9]+";$' "const INSTALLER_VERSION = \"$VERSION\";"
if [[ "$(count_matches "$PROMO_FILE" 'github\.com/skyylersiejko/scape_simple/releases/download')" == 1 ]]; then
  replace_once "$PROMO_FILE" 'github\.com/skyylersiejko/scape_simple/releases/download' 'github.com/skyylersiejko/Scape/releases/download'
fi
[[ "$(count_matches "$PROMO_FILE" "github\.com/${REPO}/releases/download")" == 1 ]] || die "RELEASE_BASE does not point at $REPO"
git diff --stat -- "${VERSION_FILES[@]}"

step "Type-check and build the browser game (public/willow) with the live settings"
npm run willow:build:live
step "Build the website (build/)"
env -u CI npm run build
step "Build the installers"
(cd "$GAME_DIR" && npm run electron:build:live && ./node_modules/.bin/electron-builder --win --x64 --publish never)
MAC_DMG="$GAME_DIR/release/Scape-$VERSION-mac.dmg"
WIN_EXE="$GAME_DIR/release/Scape-Setup-$VERSION-win.exe"
# For the installed apps (willow/electron/updates.cjs): the yml of their system names the newest version and its
# file, which is the Windows installer itself and on a Mac the zip. With a file's blockmap they fetch only what
# has changed.
MAC_ZIP="$GAME_DIR/release/Scape-$VERSION-mac.zip"
FILES=("$MAC_DMG" "$WIN_EXE" "$WIN_EXE.blockmap" "$MAC_ZIP" "$MAC_ZIP.blockmap" "$GAME_DIR/release/latest-mac.yml" "$GAME_DIR/release/latest.yml")
for f in "${FILES[@]}"; do [[ -f "$f" ]] || die "missing $f"; done
shasum -a 256 "$MAC_DMG" "$WIN_EXE" "$MAC_ZIP"

step "Check that the installed apps will take this as their update"
node "$GAME_DIR/tools/electron/check-update.mjs" "$VERSION" "${LAST#v}" || die "the installed apps would not update to this build"

step "Commit the version bump, tag and push"
git add -- "${VERSION_FILES[@]}"
unexpected="$(git status --porcelain | grep -v '^M  ' || true)"
[[ -z "$unexpected" ]] || die "unexpected changes:\n$unexpected"
git commit -m "Release v$VERSION"
git tag -a "v$VERSION" -m "Scape v$VERSION"
STAGE=tagged
git push --atomic origin "$BRANCH" "refs/tags/v$VERSION"
STAGE=pushed

step "Create the draft release on $REPO"
gh release create "v$VERSION" "${FILES[@]}" --repo "$REPO" --verify-tag --draft --title "Scape v$VERSION" --notes-file "$NOTES"
for f in "${FILES[@]}"; do
  remote_size="$(gh release view "v$VERSION" --repo "$REPO" --json assets --jq ".assets[] | select(.name == \"${f:t}\") | .size")"
  [[ "$remote_size" == "$(stat -f %z "$f")" ]] || die "uploaded size differs for ${f:t}"
done
STAGE=drafted
say_switch "\nBefore you publish:" " This question waits."
print -n "Publish release v$VERSION now? Every installed app from v1.5.2 on takes it by itself within hours. [y/N] "
read -r answer || answer=""
[[ "$answer" == y ]] || die "left as a draft"
gh release edit "v$VERSION" --repo "$REPO" --draft=false
STAGE=published
# Without a login, as the players and their apps fetch them.
for f in "${FILES[@]}"; do
  code="$(curl -s -o /dev/null -L -r 0-0 -w '%{http_code}' "https://github.com/$REPO/releases/download/v$VERSION/${f:t}" || true)"
  [[ "$code" == 206 || "$code" == 200 ]] || die "download check failed ($code) for ${f:t}"
done
# The installed apps ask GitHub for its latest release, and get to nothing else.
for attempt in 1 2 3 4 5; do
  latest="$(curl -fsSL -H 'Accept: application/json' "https://github.com/$REPO/releases/latest" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).tag_name' || true)"
  if [[ "$latest" == "v$VERSION" ]]; then break; fi
  sleep 5
done
[[ "$latest" == "v$VERSION" ]] || die "GitHub calls ${latest:-nothing} its latest release: the installed apps will not find v$VERSION"

if (( DEPLOY )); then
  step "Deploy the website to Firebase Hosting ($FIREBASE_PROJECT)"
  # CI is unset so the predeploy build (npm run build:live) does not turn CRA lint warnings into errors.
  env -u CI npx --yes "firebase-tools@$FIREBASE_TOOLS_VERSION" deploy --only hosting --project "$FIREBASE_PROJECT"
else
  print -- "\nWebsite not deployed. The owner deploys with:\n  env -u CI npx --yes firebase-tools@$FIREBASE_TOOLS_VERSION deploy --only hosting --project $FIREBASE_PROJECT"
fi
STAGE=done
print -- "\nReleased: https://github.com/$REPO/releases/tag/v$VERSION"
print -- "Reminder: the installers are not notarized (Mac: development signature only; Windows: unsigned)."
