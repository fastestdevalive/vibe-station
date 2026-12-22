#!/usr/bin/env bash
# package-cli-tarball.sh — assemble the standalone CLI release tarball.
#
#   scripts/package-cli-tarball.sh <vst-bin> <claude-acp-bin> <codex-acp-bin> <vst-tsnet-bin> <out.tar.gz>
#
# Layout (flat; scripts/install.sh installs every executable beside `vst`):
#   vst
#   claude-acp   (found by vst_agents::claude::claude_acp_bin: beside current_exe)
#   codex-acp    (found by vst_agents::codex::codex_acp_bin: beside current_exe)
#   vst-tsnet    (Tailscale Funnel helper, scripts/build-tsnet.sh; also found beside current_exe)
#   vst-tsnet-LICENSES.txt  (tsnet-helper/THIRD_PARTY_LICENSES; data, not installed)
# claude-acp / codex-acp are the pinned Rust ACP adapters (vendor/rust-acp/pins.toml,
# scripts/build-rust-acp.sh), so no bun/node is needed at runtime.

set -euo pipefail

[[ $# -eq 5 ]] || { echo "usage: $0 <vst-bin> <claude-acp-bin> <codex-acp-bin> <vst-tsnet-bin> <out.tar.gz>" >&2; exit 1; }
VST_BIN="$1"; CLAUDE_BIN="$2"; CODEX_BIN="$3"; TSNET_BIN="$4"; OUT="$5"

for f in "$VST_BIN" "$CLAUDE_BIN" "$CODEX_BIN" "$TSNET_BIN"; do
  [[ -x "$f" ]] || { echo "error: not an executable file: $f" >&2; exit 1; }
done

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp "$VST_BIN" "$STAGE/vst"
cp "$CLAUDE_BIN" "$STAGE/claude-acp"
cp "$CODEX_BIN" "$STAGE/codex-acp"
cp "$TSNET_BIN" "$STAGE/vst-tsnet"
chmod 755 "$STAGE"/vst "$STAGE"/claude-acp "$STAGE"/codex-acp "$STAGE"/vst-tsnet
# The notices the helper's licences require. Not executable, so installers ignore it.
cp "$(dirname "${BASH_SOURCE[0]}")/../tsnet-helper/THIRD_PARTY_LICENSES" "$STAGE/vst-tsnet-LICENSES.txt"
chmod 644 "$STAGE/vst-tsnet-LICENSES.txt"

mkdir -p "$(dirname "$OUT")"
COPYFILE_DISABLE=1 tar -czf "$OUT" -C "$STAGE" vst-tsnet-LICENSES.txt vst claude-acp codex-acp vst-tsnet
echo "wrote $OUT ($(du -h "$OUT" | cut -f1))" >&2
