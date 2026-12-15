# Local checks and CI

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[vibe-station system map](../system-map.md)

## Worktree or revision → local checks

- **Select the input** — `scripts/ci-local.sh` tests the current working tree by default. `--rev <sha>` selects that commit in an isolated checkout. The default steps are `rust web`. [P/local CI entry point](../../../scripts/ci-local.sh) · [P/CI steps](../../../scripts/ci-steps.sh)
- **Check process coverage** — The Docker CI path sets `VST_NATIVE_DAEMON_TESTS=1` and verifies the native-daemon test count. A successful `--native` run skips those guarded tests. [P/CI steps](../../../scripts/ci-steps.sh) · [P/native test count](../../../scripts/check-native-daemon-tests.sh) · [Development sandboxes and process safety](../development-sandbox.md)

## Push or pull request → hosted checks

- **Workflow dispatch** — Changed paths select the Rust CI workflow. Its `rust-gate.sh --workspace` result covers formatting, clippy and tests on the checked-out revision. Check the path filter if no Rust check appears. [P/Rust CI](../../../.github/workflows/rust-ci.yml) · [P/Rust gate](../../../rust/scripts/rust-gate.sh)
- **Desktop result** — Desktop Build exercises Tauri packaging and sidecar setup. Its package result is evidence for that revision. Published assets are linked to a separate run by the release tag. [P/Desktop Build](../../../.github/workflows/desktop-build.yml) · [Publishing and installing releases](platform-releases.md)
