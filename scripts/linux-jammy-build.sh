#!/bin/bash
# Build and package the Linux desktop artifacts inside Ubuntu 22.04 (glibc 2.35).
#
# Why this exists: the host runs Ubuntu 24.04 (glibc 2.39), so binaries linked
# directly on the host pick up GLIBC_2.39 symbols and fail to start on Ubuntu
# 22.04. This builds `@flowmic/protocol`, runs `pnpm --filter @flowmic/desktop
# tauri:build`, and runs `node scripts/package-linux-local.mjs` inside a
# Dockerfile-hashed `flowmic-jammy-build:22.04-<hash>` image, using a separate
# Cargo target/home.
#
# Usage:
#   bash scripts/linux-jammy-build.sh [--rebuild-image]
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

DOCKERFILE_DIR="$REPO/scripts/linux-build-image"
DOCKERFILE_PATH="$DOCKERFILE_DIR/Dockerfile"
DEFAULT_TARGET_DIR="/mnt/sata-build/flowmic-app/target-jammy"
DEFAULT_CARGO_HOME="/mnt/sata-build/flowmic-app/cargo-home-jammy"
BUILD_JOBS="${CARGO_BUILD_JOBS:-8}"
REBUILD_IMAGE=0

for arg in "$@"; do
  case "$arg" in
    --rebuild-image) REBUILD_IMAGE=1 ;;
    *)
      echo "usage: bash scripts/linux-jammy-build.sh [--rebuild-image]" >&2
      exit 2
      ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "git is required" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "node is required" >&2; exit 1; }

# Refuse a dirty git tree before building images, starting Docker, or writing build artifacts.
DIRTY="$(git -C "$REPO" status --porcelain)"
if [ -n "$DIRTY" ]; then
  echo "refusing to build Jammy Linux artifacts from a DIRTY git tree:" >&2
  printf '%s\n' "$DIRTY" | head -n 20 >&2
  echo "Commit or clean your changes first." >&2
  exit 1
fi

if [ -z "${FLOWMIC_JAMMY_TARGET_DIR:-}" ] && [ ! -d "$(dirname "$DEFAULT_TARGET_DIR")" ]; then
  echo "default Cargo target parent directory $(dirname "$DEFAULT_TARGET_DIR") does not exist; set FLOWMIC_JAMMY_TARGET_DIR and FLOWMIC_JAMMY_CARGO_HOME" >&2
  exit 1
fi
if [ -z "${FLOWMIC_JAMMY_CARGO_HOME:-}" ] && [ ! -d "$(dirname "$DEFAULT_CARGO_HOME")" ]; then
  echo "default Cargo home parent directory $(dirname "$DEFAULT_CARGO_HOME") does not exist; set FLOWMIC_JAMMY_TARGET_DIR and FLOWMIC_JAMMY_CARGO_HOME" >&2
  exit 1
fi

JAMMY_TARGET_DIR="${FLOWMIC_JAMMY_TARGET_DIR:-$DEFAULT_TARGET_DIR}"
JAMMY_CARGO_HOME="${FLOWMIC_JAMMY_CARGO_HOME:-$DEFAULT_CARGO_HOME}"

DOCKERFILE_HASH="$(node -e "const fs=require('node:fs'),c=require('node:crypto');process.stdout.write(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex').slice(0,12));" "$DOCKERFILE_PATH")"
IMAGE="flowmic-jammy-build:22.04-${DOCKERFILE_HASH}"

VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"
HEAD_SHA="$(git rev-parse HEAD)"

if [ "$REBUILD_IMAGE" -eq 1 ] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "Building $IMAGE from $DOCKERFILE_DIR ..."
  docker build -t "$IMAGE" "$DOCKERFILE_DIR"
fi

# Clean any prior owned output directory for this version upfront so a failed
# tauri:build or interrupted run leaves nothing stale behind.
node -e "
const fs = require('node:fs'), path = require('node:path');
const out = path.join(process.argv[1], '.local', 'linux-artifacts', process.argv[2]);
if (fs.existsSync(out)) {
  const marker = path.join(out, '.flowmic-linux-artifacts.json');
  if (!fs.existsSync(marker) && fs.readdirSync(out).length > 0) {
    throw new Error('refusing to clear unowned non-empty ' + out);
  }
  fs.rmSync(out, { recursive: true, force: true });
}
" "$REPO" "$VERSION"

mkdir -p "$JAMMY_TARGET_DIR" "$JAMMY_CARGO_HOME"

DOCKER_MOUNTS=(
  -v "$REPO:$REPO:rw"
  -v "$JAMMY_TARGET_DIR:$JAMMY_TARGET_DIR:rw"
  -v "$JAMMY_CARGO_HOME:$JAMMY_CARGO_HOME:rw"
)

# Linked worktrees carry a `.git` file pointing at the main repo's `.git/worktrees/<name>`.
# Mount the common git dir so `git rev-parse HEAD` and `git status --porcelain` work inside
# the container (needed by scripts/build-stamp/with-build-sha.mjs).
GIT_COMMON_DIR="$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)"
if [ "$GIT_COMMON_DIR" != "$REPO/.git" ]; then
  DOCKER_MOUNTS+=(-v "$GIT_COMMON_DIR:$GIT_COMMON_DIR:ro")
fi

CONTAINER_NAME="flowmic-jammy-build-$$"

echo "Running Jammy build in $CONTAINER_NAME ($IMAGE, target=$JAMMY_TARGET_DIR, cargo_home=$JAMMY_CARGO_HOME, jobs=$BUILD_JOBS)..."
docker run --rm \
  --name "$CONTAINER_NAME" \
  --user "$(id -u):$(id -g)" \
  "${DOCKER_MOUNTS[@]}" \
  -w "$REPO" \
  -e HOME="/tmp/flowmic-jammy-home" \
  -e CARGO_TARGET_DIR="$JAMMY_TARGET_DIR" \
  -e CARGO_HOME="$JAMMY_CARGO_HOME" \
  -e CARGO_BUILD_JOBS="$BUILD_JOBS" \
  -e GIT_OPTIONAL_LOCKS=0 \
  "$IMAGE" \
  bash -c '
    set -euo pipefail
    umask 0002
    mkdir -p "$HOME"
    git config --global --add safe.directory "*" >/dev/null 2>&1 || true
    echo "Container OS: $(. /etc/os-release && echo "$PRETTY_NAME")"
    echo "Toolchain: node=$(node -v) pnpm=$(pnpm -v) rustc=$(rustc --version)"
    pnpm verify:protocol-dist
    pnpm --filter @flowmic/i18n-web --fail-if-no-match build
    pnpm --filter @flowmic/stt-cloud --fail-if-no-match build
    pnpm --filter @flowmic/server-core --fail-if-no-match build
    pnpm --filter @flowmic/desktop tauri:build
    node scripts/package-linux-local.mjs --target-dir "$CARGO_TARGET_DIR"
  '

echo "LINUX JAMMY BUILD OK ${VERSION} ${HEAD_SHA}"
