# Publishing and installing releases

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[vibe-station system map](../system-map.md)

## Tag → published release assets

- **Preflight** — `refs/tags/v<semver>` + `GITHUB_SHA` → verify the workflow ref, version sync, key pins and reachability from `origin/main`. An already published tag is rejected. [P/release preflight](../../../.github/workflows/release.yml) · [Updates and releases](../../UPDATE.md)
- **Build and publish** — Build artifacts → sign and collect by expected asset name → `release-assets` with `SHA256SUMS` and `SHA256SUMS.minisig` → attest and publish. Verify the release tag as well as an asset's filename before linking it. [P/release jobs](../../../.github/workflows/release.yml) · [Release notes format](../../RELEASE-NOTES.md)

## Published bytes → verified install

- **Updater gate** — Require both manifest files, verify the signature and bind it to the requested version, and require a version newer than the running one. Match the downloaded asset's SHA-256 before install. The daemon and installer pin the same release keys. [P/download verification](../../../rust/vst-daemon/src/update/install/download.rs) · [P/key parity check](../../../scripts/check-pinned-keys-in-sync.sh)
- **Installer fallback** — On macOS, `install.sh` uses Apple code signing when minisign and compatible OpenSSL are unavailable. It checks each binary's pinned Developer ID team and expected code identifier. Manifest hashes detect corruption in this mode. [P/installer](../../../scripts/install.sh) · [Updates and releases](../../UPDATE.md)
