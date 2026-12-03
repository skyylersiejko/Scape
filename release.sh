#!/bin/zsh
# Release Scape from master to github.com/skyylersiejko/Scape.
#
#   ./release.sh --check <x.y.z>                    preflight only; changes nothing but a git fetch
#   ./release.sh <x.y.z> --notes <file> [--deploy]  full release
#
# Flow: preflight -> bump the version in package.json, bot-demo/package.json, Main.js and
# BotDemoPromo.js (INSTALLER_VERSION; RELEASE_BASE switches from scape_simple to Scape on the
# first release) -> build game, website and installers -> commit only those files -> annotated
# tag -> push master and tag -> draft release with both installers -> size check -> publish
# after a y/N prompt -> download check -> website deploy only with --deploy.
# The installers are not code-signed or notarized.
set -euo pipefail

REPO="skyylersiejko/Scape"
BRANCH="master"
FIREBASE_PROJECT="scape-fc6ca"
FIREBASE_TOOLS_VERSION="15.38.0"
ROOT_DIR="${0:A:h}"
BOT_DIR="$ROOT_DIR/bot-demo"
PROMO_FILE="src/components/BotDemoPromo/BotDemoPromo.js"
MAIN_FILE="src/components/Main/Main.js"
VERSION_FILES=(package.json package-lock.json bot-demo/package.json bot-demo/package-lock.json "$MAIN_FILE" "$PROMO_FILE")

die() { print -u2 -- "release.sh: $*"; exit 1; }
step() { print -- "\n==> $*"; }
count_matches() { grep -c -E -- "$2" "$1" || true; }
replace_once() {
  local file="$1" pattern="$2" replacement="$3"
  [[ "$(count_matches "$file" "$pattern")" == 1 ]] || die "$file: expected exactly one line matching /$pattern/"
  sed -i '' -E "s|$pattern|$replacement|" "$file"
}

CHECK_ONLY=0
DEPLOY=0
VERSION=""
NOTES=""
while (( $# )); do
  case "$1" in
    --check) CHECK_ONLY=1 ;;
    --deploy) DEPLOY=1 ;;
    --notes) shift; NOTES="${1:-}" ;;
    -*) die "unknown option: $1" ;;
    *) VERSION="$1" ;;
  esac
  shift
done

print -r -- "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "usage: ./release.sh --check <x.y.z> | ./release.sh <x.y.z> --notes <file> [--deploy]"
cd "$ROOT_DIR"

step "Preflight"
command -v gh >/dev/null || die "gh (GitHub CLI) is not installed"
gh auth status >/dev/null 2>&1 || die "gh is not logged in"
[[ "$(git rev-parse --abbrev-ref HEAD)" == "$BRANCH" ]] || die "not on $BRANCH"
[[ -z "$(git status --porcelain)" ]] || die "working tree is not clean"
git remote get-url origin | grep -Eq "github\.com[:/]${REPO}(\.git)?$" || die "origin is not $REPO"
git fetch --quiet --tags origin "$BRANCH"
[[ "$(git rev-parse HEAD)" == "$(git rev-parse "origin/$BRANCH")" ]] || die "HEAD is not origin/$BRANCH"
CURRENT="$(node -p "require('./bot-demo/package.json').version")"
[[ "$VERSION" != "$CURRENT" && "$(printf '%s\n%s\n' "$CURRENT" "$VERSION" | sort -V | tail -1)" == "$VERSION" ]] || die "version $VERSION must be greater than $CURRENT"
if git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null; then die "tag v$VERSION already exists"; fi
[[ -z "$(git ls-remote --tags origin "refs/tags/v$VERSION")" ]] || die "tag v$VERSION already exists on origin"
for bin in node_modules/.bin/react-scripts bot-demo/node_modules/.bin/tsc bot-demo/node_modules/.bin/vite bot-demo/node_modules/.bin/electron-builder; do
  [[ -x "$bin" ]] || die "missing $bin; run: npm run setup"
done
[[ "$(count_matches "$MAIN_FILE" '> version [0-9]+\.[0-9]+\.[0-9]+<')" == 1 ]] || die "$MAIN_FILE: version label not found exactly once"
[[ "$(count_matches "$PROMO_FILE" '^const INSTALLER_VERSION = "[0-9]+\.[0-9]+\.[0-9]+";$')" == 1 ]] || die "$PROMO_FILE: INSTALLER_VERSION not found exactly once"
[[ "$(count_matches "$PROMO_FILE" 'github\.com/skyylersiejko/(scape_simple|Scape)/releases/download')" == 1 ]] || die "$PROMO_FILE: RELEASE_BASE not found exactly once"
print "Preflight OK: v$CURRENT -> v$VERSION from $(git rev-parse --short HEAD)"
if (( CHECK_ONLY )); then exit 0; fi
[[ -n "$NOTES" && -f "$NOTES" ]] || die "pass --notes <file> with the release notes"

step "Bump version $CURRENT -> $VERSION"
npm version "$VERSION" --no-git-tag-version >/dev/null
(cd "$BOT_DIR" && npm version "$VERSION" --no-git-tag-version >/dev/null)
replace_once "$MAIN_FILE" '> version [0-9]+\.[0-9]+\.[0-9]+<' "> version $VERSION<"
replace_once "$PROMO_FILE" '^const INSTALLER_VERSION = "[0-9]+\.[0-9]+\.[0-9]+";$' "const INSTALLER_VERSION = \"$VERSION\";"
if [[ "$(count_matches "$PROMO_FILE" 'github\.com/skyylersiejko/scape_simple/releases/download')" == 1 ]]; then
  replace_once "$PROMO_FILE" 'github\.com/skyylersiejko/scape_simple/releases/download' 'github.com/skyylersiejko/Scape/releases/download'
fi
[[ "$(count_matches "$PROMO_FILE" "github\.com/${REPO}/releases/download")" == 1 ]] || die "RELEASE_BASE does not point at $REPO"
git diff --stat -- "${VERSION_FILES[@]}"

step "Type-check and build the browser game (public/bot-demo)"
npm run bot-demo:build
step "Build the website (build/)"
env -u CI npm run build
step "Build the installers"
(cd "$BOT_DIR" && npm run electron:build && ./node_modules/.bin/electron-builder --win --x64)
MAC_DMG="$BOT_DIR/release/Scape-$VERSION-mac.dmg"
WIN_EXE="$BOT_DIR/release/Scape-Setup-$VERSION-win.exe"
[[ -f "$MAC_DMG" ]] || die "missing $MAC_DMG"
[[ -f "$WIN_EXE" ]] || die "missing $WIN_EXE"
shasum -a 256 "$MAC_DMG" "$WIN_EXE"

step "Commit the version bump, tag and push"
git add -- "${VERSION_FILES[@]}"
unexpected="$(git status --porcelain | grep -v '^M  ' || true)"
[[ -z "$unexpected" ]] || die "unexpected changes:\n$unexpected"
git commit -m "Release v$VERSION"
git tag -a "v$VERSION" -m "Scape v$VERSION"
git push origin "$BRANCH"
git push origin "refs/tags/v$VERSION"

step "Create the draft release on $REPO"
gh release create "v$VERSION" "$MAC_DMG" "$WIN_EXE" --repo "$REPO" --verify-tag --draft --title "Scape v$VERSION" --notes-file "$NOTES"
for f in "$MAC_DMG" "$WIN_EXE"; do
  remote_size="$(gh release view "v$VERSION" --repo "$REPO" --json assets --jq ".assets[] | select(.name == \"${f:t}\") | .size")"
  [[ "$remote_size" == "$(stat -f %z "$f")" ]] || die "uploaded size differs for ${f:t}"
done
print -n "Publish release v$VERSION now? [y/N] "
read -r answer
[[ "$answer" == y ]] || die "left as a draft; publish later with: gh release edit v$VERSION --repo $REPO --draft=false"
gh release edit "v$VERSION" --repo "$REPO" --draft=false
for name in "Scape-$VERSION-mac.dmg" "Scape-Setup-$VERSION-win.exe"; do
  code="$(curl -s -o /dev/null -L -r 0-0 -w '%{http_code}' "https://github.com/$REPO/releases/download/v$VERSION/$name")"
  [[ "$code" == 206 || "$code" == 200 ]] || die "download check failed ($code) for $name"
done

if (( DEPLOY )); then
  step "Deploy the website to Firebase Hosting ($FIREBASE_PROJECT)"
  # CI is unset so the predeploy build (npm run build:all) does not turn CRA lint warnings into errors.
  env -u CI npx --yes "firebase-tools@$FIREBASE_TOOLS_VERSION" deploy --only hosting --project "$FIREBASE_PROJECT"
else
  print -- "\nWebsite not deployed. The owner deploys with:\n  env -u CI npx --yes firebase-tools@$FIREBASE_TOOLS_VERSION deploy --only hosting --project $FIREBASE_PROJECT"
fi
print -- "\nReleased: https://github.com/$REPO/releases/tag/v$VERSION"
print -- "Reminder: the installers are not code-signed or notarized."
