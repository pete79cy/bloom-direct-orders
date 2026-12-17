#!/usr/bin/env bash
# Pull-based deploy for the Bloom Direct Orders PWA — runs ON THE VPS.
#
# GitHub builds the app on every push to main and publishes the finished
# bundle to the `deploy-dist` branch (see .github/workflows/deploy.yml).
# This script asks GitHub which build is current; when it differs from the
# one installed, it downloads that build and swaps it into the web root.
# Nothing is built here, and GitHub needs no SSH access to the server.
#
# Install once as root, then let root's cron run it (the default paths —
# /usr/local/bin, /var/log, /var/www/.direct-orders-deploy — are root's):
#
#   sudo curl -fsSL https://raw.githubusercontent.com/pete79cy/bloom-direct-orders/main/scripts/vps-pull-deploy.sh \
#     -o /usr/local/bin/bdo-pull-deploy && sudo chmod +x /usr/local/bin/bdo-pull-deploy
#   */5 * * * * /usr/local/bin/bdo-pull-deploy >> /var/log/bdo-pull-deploy.log 2>&1
#
# An unprivileged user works too, given write access to the web root, a
# BDO_STATE_DIR it owns and a log file it can write.
#
# Run it by hand at any time to deploy immediately. It prints nothing when
# the installed build is already current, so the cron log stays short.
#
# Settings (environment variables, all optional):
#   BDO_TARGET       web root nginx serves            (/var/www/direct-orders)
#   BDO_STATE_DIR    staging + installed-build record (/var/www/.direct-orders-deploy)
#   BDO_REPO_URL     git URL holding the branch
#   BDO_BRANCH       branch with the built bundle     (deploy-dist)
#   BDO_TARBALL_URL  download URL; %s is replaced by the build's commit id
set -euo pipefail

TARGET="${BDO_TARGET:-/var/www/direct-orders}"
STATE_DIR="${BDO_STATE_DIR:-/var/www/.direct-orders-deploy}"
REPO_URL="${BDO_REPO_URL:-https://github.com/pete79cy/bloom-direct-orders.git}"
BRANCH="${BDO_BRANCH:-deploy-dist}"
TARBALL_URL="${BDO_TARBALL_URL:-https://codeload.github.com/pete79cy/bloom-direct-orders/tar.gz/%s}"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { log "ERROR: $*" >&2; exit 1; }

[ -d "$TARGET" ] || fail "web root $TARGET does not exist"
[ -w "$TARGET" ] || fail "no write access to $TARGET — run as root or as its owner"
mkdir -p "$STATE_DIR" 2>/dev/null \
  || fail "cannot create $STATE_DIR — run as root, or set BDO_STATE_DIR to a directory you own"

# One run at a time: a slow download must not overlap the next cron tick.
exec 9>"$STATE_DIR/lock"
if command -v flock >/dev/null 2>&1; then
  flock -n 9 || exit 0
fi

remote_sha="$(git ls-remote "$REPO_URL" "refs/heads/$BRANCH" | cut -f1)"
[ -n "$remote_sha" ] || fail "branch $BRANCH not found at $REPO_URL"

installed_sha="$(cat "$STATE_DIR/installed-sha" 2>/dev/null || true)"
[ "$remote_sha" = "$installed_sha" ] && exit 0

staging="$STATE_DIR/staging"
rm -rf "$staging"
mkdir -p "$staging"
trap 'rm -rf "$staging"' EXIT

# Download to a file first: a cut-off transfer fails here, before anything
# under the web root is touched.
# shellcheck disable=SC2059
url="$(printf "$TARBALL_URL" "$remote_sha")"
curl -fsSL --retry 3 --max-time 120 -o "$STATE_DIR/build.tar.gz" "$url" \
  || fail "download failed: $url"
tar xzf "$STATE_DIR/build.tar.gz" -C "$staging" --strip-components=1 \
  || fail "the downloaded archive could not be unpacked"
rm -f "$STATE_DIR/build.tar.gz"

[ -s "$staging/index.html" ] || fail "build $remote_sha has no index.html — not installing it"
[ -d "$staging/assets" ] || fail "build $remote_sha has no assets/ — not installing it"

# Copy the new files in first, index.html last, so a page load during the
# swap never gets an index.html that points at assets not yet on disk…
mv "$staging/index.html" "$STATE_DIR/index.html.new"
cp -a "$staging/." "$TARGET/"
cp -a "$STATE_DIR/index.html.new" "$TARGET/index.html"
mv "$STATE_DIR/index.html.new" "$staging/index.html"

# …then drop whatever the new build no longer contains (old hashed chunks).
# Top-level dot-entries (.well-known and the like) are not the app's: kept.
( cd "$TARGET" && find . -mindepth 1 -not -path './.*' \( -type f -o -type l \) -print0 ) |
  while IFS= read -r -d '' f; do
    [ -e "$staging/$f" ] || rm -f "$TARGET/$f"
  done
find "$TARGET" -mindepth 1 -not -path "$TARGET/.*" -type d -empty -delete

printf '%s\n' "$remote_sha" > "$STATE_DIR/installed-sha"
source_sha="$(cat "$TARGET/version.txt" 2>/dev/null | head -n1 || true)"
log "deployed build $remote_sha (source ${source_sha:-unknown}) to $TARGET"
