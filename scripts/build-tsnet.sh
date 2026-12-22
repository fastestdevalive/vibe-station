#!/usr/bin/env bash
# build-tsnet.sh — build the Tailscale Funnel helper (tsnet-helper/) and print its path.
#
#   scripts/build-tsnet.sh <host|linux/amd64|linux/arm64|darwin/arm64|<rust-triple>> [--docker]
#
# Uses a local `go` >= the version in tsnet-helper/go.mod, else (or with --docker) the
# golang:1.27 image. Static (CGO_ENABLED=0), so the Linux build serves glibc and musl alike.
# Output: tsnet-helper/dist/<rust-triple>/vst-tsnet. A rust triple keeps its own name; the
# GOOS/GOARCH form uses the gnu triple on Linux.
# Version printed by `vst-tsnet --version`: $VST_VERSION, else the rust workspace version.
# Output contract: ONLY the binary path on stdout; logs on stderr.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$REPO_ROOT/tsnet-helper"
usage() { echo "usage: $0 <host|linux/amd64|linux/arm64|darwin/arm64|<rust-triple>> [--docker]" >&2; exit 1; }

TARGET=""; DOCKER=0
for arg in "$@"; do
  case "$arg" in
    --docker) DOCKER=1 ;;
    -*) usage ;;
    *) [ -z "$TARGET" ] || usage; TARGET="$arg" ;;
  esac
done
[ -n "$TARGET" ] || usage

if [ "$TARGET" = host ]; then
  case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "error: unsupported host OS $(uname -s)" >&2; exit 1 ;; esac
  case "$(uname -m)" in x86_64 | amd64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) echo "error: unsupported host CPU $(uname -m)" >&2; exit 1 ;; esac
  TARGET="$os/$arch"
fi
case "$TARGET" in
  linux/amd64 | x86_64-unknown-linux-gnu) GOOS=linux; GOARCH=amd64; TRIPLE=x86_64-unknown-linux-gnu ;;
  linux/arm64 | aarch64-unknown-linux-gnu) GOOS=linux; GOARCH=arm64; TRIPLE=aarch64-unknown-linux-gnu ;;
  x86_64-unknown-linux-musl) GOOS=linux; GOARCH=amd64; TRIPLE="$TARGET" ;;
  aarch64-unknown-linux-musl) GOOS=linux; GOARCH=arm64; TRIPLE="$TARGET" ;;
  darwin/arm64 | aarch64-apple-darwin) GOOS=darwin; GOARCH=arm64; TRIPLE=aarch64-apple-darwin ;;
  darwin/amd64 | x86_64-apple-darwin) GOOS=darwin; GOARCH=amd64; TRIPLE=x86_64-apple-darwin ;; # Intel dev hosts only; not shipped
  *) echo "error: unsupported target $TARGET" >&2; exit 1 ;;
esac

VERSION="${VST_VERSION:-$(awk '/^\[/{s=$0} s=="[workspace.package]" && /^version = "/{gsub(/^version = "|"$/,""); print; exit}' "$REPO_ROOT/rust/Cargo.toml")}"
[[ "$VERSION" =~ ^[0-9A-Za-z.+-]+$ ]] || { echo "error: bad version '$VERSION'" >&2; exit 1; }
# ts_omit_logtail: tsnet's logger keeps a local buffer that would hold sign-in URLs.
TAGS=ts_omit_logtail
LDFLAGS="-s -w -X main.version=$VERSION"
OUT="dist/$TRIPLE/vst-tsnet" # relative to tsnet-helper/
mkdir -p "$SRC/dist/$TRIPLE"

# True when the local go is at least go.mod's `go` version (without fetching another toolchain).
local_go_ok() {
  command -v go >/dev/null 2>&1 || return 1
  local have need
  have="$(GOTOOLCHAIN=local go env GOVERSION 2>/dev/null | sed 's/^go//; s/[^0-9.].*$//')"
  need="$(awk '$1=="go"{print $2; exit}' "$SRC/go.mod")"
  [ -n "$have" ] && [ "$(printf '%s\n%s\n' "$need" "$have" | sort -t. -k1,1n -k2,2n -k3,3n | head -n1)" = "$need" ]
}

# Build to a temp name, then rename: the old file may be running or mounted.
if [ "$DOCKER" = 0 ] && local_go_ok; then
  (cd "$SRC" && CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" go build -tags="$TAGS" -trimpath -ldflags="$LDFLAGS" -o "$OUT.new" .) >&2
else
  command -v docker >/dev/null 2>&1 || { echo "error: need go >= $(awk '$1=="go"{print $2; exit}' "$SRC/go.mod") or docker" >&2; exit 1; }
  # Module and build caches are shared volumes; chown hands the output back to the host user.
  docker run --rm -v "$SRC:/src" -w /src \
    -v vst-tsnet-gomod:/go/pkg/mod -v vst-tsnet-gocache:/root/.cache/go-build \
    -e CGO_ENABLED=0 -e GOOS="$GOOS" -e GOARCH="$GOARCH" \
    golang:1.27 sh -c 'go build -tags="$4" -trimpath -buildvcs=false -ldflags="$1" -o "$2" . && chown -R "$3" dist' \
    sh "$LDFLAGS" "$OUT.new" "$(id -u):$(id -g)" "$TAGS" >&2
fi
mv -f "$SRC/$OUT.new" "$SRC/$OUT"
echo "$SRC/$OUT"
