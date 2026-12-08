<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: In-app downloads (versioned file in ~/Downloads, Install / Show in Finder)

> The daemon downloads the `.dmg` / `.deb` update itself into the daemon host's `~/Downloads` under a versioned, never-clobbering name, then the UI offers **Install** (open with the OS handler) and **Show in Finder/folder**; CI artifact names gain the version.

**Issue:** downloads-download-generated (vs-339)
**Branch:** `downloads-download-generated` (already checked out — do not create another branch)
**Status:** WIP
**PRD:** none (decisions recorded in Key Decisions below)

**Already done — do NOT redo:** commit `2de0d965c` removed the duplicate Tauri click interceptor in `desktop/src-tauri/src/main.rs` (the "download starts twice" bug) and added `desktop/src-tauri/capabilities/project-windows.json` (`shell:allow-open` for `project-*` windows).

**Reference files:**
- Wire types (source of truth): `rust/vst-types/src/rest/update.rs`
- Install pipeline: `rust/vst-daemon/src/update/install/mod.rs`, `install/manual.rs`, `install/download.rs`
- Service / state: `rust/vst-daemon/src/update/service/{mod,ops}.rs`, `rust/vst-daemon/src/update/state.rs`
- Routes: `rust/vst-daemon/src/update/routes.rs`
- CLI: `rust/vst-cli/src/commands/update_install.rs`
- Web: `web-ui/src/api/{types,update}.ts`, `web-ui/src/components/update/*`, `web-ui/src/hooks/useUpdateStore.ts`
- CI: `.github/workflows/desktop-build.yml`, `scripts/ci-steps.sh`, `rust/scripts/rust-gate.sh`

---

## Problem & Concept

- macOS `.dmg` updates are handed to the browser, which (a) lands an unversioned `vibe-station-aarch64-apple-darwin.dmg` that can't be told apart from older copies in `~/Downloads`, and (b) is useless from a phone or remote browser.
- The `.deb` path already downloads in-daemon, but overwrites a same-named file in `~/Downloads`, writes straight to the final name (no `.part`), and its tests write into the developer's real `~/Downloads`.
- Success: one daemon-owned save path for both packages → `~/Downloads/vibe-station-<ver>-<triple>.<ext>` (suffix ` (1)` … on collision), signature-verified; the dialog then shows **Install** + **Show in Finder** (desktop/browser) or a read-only "Downloaded to <path> on the host" (phone).

## Out of Scope

- Renaming or duplicating GitHub release assets (installed updaters and `scripts/install.sh` match exact names — see Research § Asset names).
- Settings > Updates (`web-ui/src/components/settings/UpdateSetting*.tsx`) — keeps its `canInstall`-gated buttons; the phone path is the update dialog only.
- Auto-opening the dmg after download (Install is an explicit click).
- Windows / Intel macOS (no assets exist).

## Requirements

| # | Requirement |
|---|-------------|
| 1 | The daemon downloads the `.dmg` (macOS) and `.deb` (Linux) itself; the browser download link for the dmg is removed |
| 2 | Destination: `$HOME/Downloads` if it is a directory, else `<vst_home>/downloads` (created 0700) |
| 3 | File name: `vibe-station-<version>-<rest>` where `<rest>` = asset name minus a leading `vibe-station-` |
| 4 | Name taken → `<stem> (1).<ext>` … `<stem> (99).<ext>`; never overwrite an existing file |
| 5 | Download goes to a hidden `.<final-name>.part` file; sha256 checked against the signed `SHA256SUMS`; only then published under the final name |
| 6 | Final file mode 0644; macOS `.dmg` gets a `com.apple.quarantine` xattr (best effort, warn on failure) |
| 7 | The saved file is recorded in `update-state.json` (`lastDownload`) and exposed as `UpdateStatus.downloaded` while still newer than the running version and still a regular file |
| 8 | `POST /api/update/downloaded/open {action:"install"|"reveal"}` acts ONLY on the recorded file, after integrity checks; no path in the request |
| 9 | Install = `open <file>` (macOS) / `xdg-open <file>` (Linux); Reveal = `open -R <file>` (macOS) / `xdg-open <dir>` (Linux); 10 s bound |
| 10 | Phone (Mobile token) may start an install ONLY when every detected target is a non-auto dmg/deb (`canDownload`); open/reveal stay 403 for phones |
| 11 | Linux keeps the copyable `sudo apt install '<path>'` command next to Install |
| 12 | `vst update install` asks for consent before a dmg download (same as deb) and prints the saved path + how to open it |
| 13 | `desktop-build.yml` artifact names carry `<version>-<shortsha>` |
| 14 | `docs/UPDATE.md` describes the new flow; `web-ui/src/api/types.ts` mirrors every wire change in the same commit |

---

## Change Map

```
rust/vst-types/src/rest/
  update.rs              ~ DownloadedFile, open body, codes
rust/vst-daemon/src/update/
  exec.rs                ~ run_status helper
  opener.rs              + verify + open/reveal argv
  mod.rs                 ~ declare opener
  routes.rs              ~ open route, phone scope
  state.rs               ~ lastDownload field
  install/
    mod.rs               ~ package downloads wiring
    save.rs              + shared save path
    manual.rs            - deleted (moved to save.rs)
    download.rs            (context: download_verified)
  service/
    mod.rs               ~ snapshot downloaded
    ops.rs               ~ persist, scope, open
rust/vst-cli/src/commands/
  update_install.rs      ~ dmg consent, print path
web-ui/src/api/
  types.ts               ~ mirror wire types
  update.ts              ~ openDownloaded()
web-ui/src/hooks/
  useUpdateStore.ts      ~ canDownload
web-ui/src/components/update/
  DownloadedFileBlock.tsx + path, steps, command
  ManualUpdateView.tsx   ~ Install / Show buttons
  ManualStepsBlock.tsx   ~ drop dmg/deb branches
  UpdateDialog.tsx       ~ open handler, ctx
  UpdateDialogViews.tsx  ~ phone download button
  dialogContext.ts       ~ new ctx fields
  updateView.ts          ~ downloaded → manual
  errorRecovery.tsx      ~ new error copy
.github/workflows/
  desktop-build.yml      ~ versioned artifact names
docs/
  UPDATE.md              ~ document new flow
```

`+` new file · `~` modified · `-` deleted · unmarked = context only.

| Today | After this plan |
|-------|-----------------|
| dmg: dialog shows a `<a href target=_blank>` "Download .dmg" to GitHub | dmg: daemon downloads + verifies into `~/Downloads`, progress in the dialog |
| deb: saved as the bare asset name, overwriting any same-named file | deb: same versioned, non-clobbering save path as the dmg |
| Saved file name `vibe-station-aarch64-apple-darwin.dmg` | `vibe-station-0.0.12-beta-aarch64-apple-darwin.dmg` (+ ` (1)` if taken) |
| After download: copy-command only (deb), nothing (dmg) | **Install** + **Show in Finder/folder** buttons; deb keeps the copy command |
| Download result lost on daemon restart (in-memory `lastResult`) | `lastDownload` persisted; buttons survive a restart |
| Phone: every update action 403 | Phone can start a package-only download; sees "Downloaded to <path> on the host" |
| `vst update install` on a dmg opens the browser without consent | Asks consent (or `--yes`), downloads, prints path + `open '<path>'` |
| CI artifacts `vibe-station-<target>.dmg` | `vibe-station-<ver>-<sha7>-<target>.dmg` |

---

## Research

- `rust/vst-daemon/src/update/install/manual.rs:24-55` — `dmg_steps` emits an `open_url` step with the GitHub asset URL; no download.
- `install/manual.rs:59-136` — `deb_download` resolves `$HOME/Downloads` via `std::env::var("HOME")` (real HOME in tests) and saves as `asset.name`.
- `install/download.rs:280-299` — `prepare_dest` deletes any existing file at the destination → clobbers the user's file; `stream_to_file` (`:302-365`) writes directly to `dest` (mode 0600).
- `install/download.rs:219-277` — `download_verified` is the bounded primitive (https-only, 60 s idle, total budget, size cap, cancel, sha256, deletes `dest` on failure) — reused as-is with `dest = .part`.
- `install/mod.rs:254-281` + `:389-452` — deb is fetched before replace; dmg only adds steps; `deb_path` is set on `InstallResult`.
- `install/mod.rs:91-107` — `dmg_asset` / `deb_asset` fall back to any `*.dmg` / `*.deb`, so tests work on Linux CI.
- `service/mod.rs:108-114` — `Runtime.last_result` is in-memory only ("lost on restart by design").
- `state.rs:52-91` — `StateFile` fields use `#[serde(default, deserialize_with = "lenient")]` so older binaries survive new fields.
- `routes.rs:26-35`, `:48` — `require_mutating_scope` 403s every Mobile token; `can_install` = that check.
- `detect.rs:210-215` — a `.app` bundle exe is classified `Dmg` with `auto: false`; `deb` likewise (`:218-224`).
- `exec.rs:15-50` — only `run_first_line` exists (stdout-first-line, returns `None` on failure); no exit-status helper.
- Asset names: `platform.rs:24-50` + exact matches at `install/mod.rs:88,93,102`, `service/mod.rs:340-347`, `scripts/install.sh:450` — renaming release assets would break installed updaters.
- `rust/vst-cli/src/commands/update_install.rs:259-267` — dmg-only skips the consent prompt because it "merely opens a URL".
- `.github/workflows/desktop-build.yml:101-123` — artifact `name:` is `vibe-station-<target>.<ext>`; no consumers.
- **Root cause:** the dmg flow predates in-daemon downloads; the deb save path was written without collision or `.part` handling.

---

## Architecture Diagram

```mermaid
flowchart LR
  subgraph Web["web-ui (browser / Tauri / phone)"]
    Dlg[UpdateDialog + ManualUpdateView]
    Store[useUpdateStore]
  end
  subgraph Daemon["vst-daemon update module"]
    R[routes.rs]
    Svc[service ops.rs]
    Inst[install/mod.rs run_inner]
    Save[install/save.rs]
    Op[opener.rs]
    State[(update-state.json lastDownload)]
  end
  GH[(GitHub release assets + SHA256SUMS)]
  FS[(host ~/Downloads)]
  OS[open / xdg-open]

  Dlg -- "POST /api/update/install" --> R
  Dlg -- "POST /api/update/downloaded/open" --> R
  R -- "start_install_with(scope)" --> Svc
  R -- "open_downloaded(action)" --> Svc
  Svc -- "run_install(ctx)" --> Inst
  Inst -- "save_package()" --> Save
  Save -- "download_verified(.part)" --> GH
  Save -- "publish no-clobber" --> FS
  Svc -- "persist lastDownload" --> State
  Svc -- "verify + argv" --> Op
  Op -- "bounded spawn" --> OS
  Svc -- "WS update:progress / installed (UpdateStatus.downloaded)" --> Store
```

---

## Design Details

### System Boundaries

| Boundary | Fields + types | Errors | Source of truth |
|----------|----------------|--------|-----------------|
| Web ↔ Daemon: `GET /api/update/check` | `UpdateStatus & { canInstall: bool, canDownload: bool }` | unchanged | daemon |
| Web ↔ Daemon: `POST /api/update/install` | no body → 202 `UpdateStatus` | 403 `mobile_read_only` (phone and not package-only) · 409 `update_in_progress` / `restart_in_progress` · 422 `<UpdateReason>` | daemon |
| Web ↔ Daemon: `POST /api/update/downloaded/open` | `{ action: "install" \| "reveal" }` → 200 `{ ok: true }` | 403 `mobile_read_only` · 404 `no_download` · 409 `download_missing` / `download_changed` · 422 `cannot_open_on_host` | daemon state `lastDownload` |
| WS `update:*` events | carry whole `UpdateStatus` incl. `downloaded` | — | daemon |
| Daemon ↔ disk | `update-state.json` `lastDownload: DownloadedFile` | unreadable value → dropped (lenient) | `UpdateService` (single writer) |
| Daemon ↔ OS | argv only, no shell; `/usr/bin/open`, `xdg-open`, `/usr/bin/xattr` | non-zero exit / timeout → error | — |
| `install` module ↔ `service` (in-process) | `InstallCtx.downloads_dir: PathBuf`; `InstallResult.downloaded: Option<DownloadedFile>` | `UpdateError` | `run_install` never writes state (`install/mod.rs:1-3`) |

### Critical User Journeys (CUJs)

#### CUJ 1 — Desktop/browser: download dmg, then Install

```mermaid
sequenceDiagram
  participant U as User (Mac browser or Tauri)
  participant W as web-ui UpdateDialog
  participant D as daemon
  participant G as GitHub
  participant F as ~/Downloads
  U->>W: click Update now
  W->>D: POST /api/update/install
  D-->>W: 202 UpdateStatus(install: preflight)
  D->>G: GET SHA256SUMS + .minisig, verify signature
  D->>G: GET dmg asset into .vibe-station-0.0.12-beta-aarch64-apple-darwin.dmg.part
  D-->>W: WS update:progress (downloading pct)
  D->>F: sha256 ok, xattr quarantine, create_new final name, rename .part over it
  D-->>W: WS update:installed (downloaded set, lastResult)
  W-->>U: manual view: Saved to path + Install + Show in Finder
  U->>W: click Install
  W->>D: POST /api/update/downloaded/open {action: install}
  D->>D: verify record (exists, regular file, dir, name, sha256)
  D->>F: /usr/bin/open path (10 s bound)
  D-->>W: 200 {ok: true}
```

- **Error path:** signature/sha mismatch → `.part` deleted, 422-style install error view ("Download failed verification. Nothing was changed.").
- **Error path:** file deleted after download → snapshot drops `downloaded` → dialog falls back to the "available" view (Update now re-downloads).
- **Error path:** file modified → open returns 409 `download_changed` → dialog error line + "Download again" button.

#### CUJ 2 — Phone viewer

```
Phone opens update dialog (Mobile token; canInstall=false, canDownload=true)
  → sees notice "Downloads to the host computer's Downloads folder" + "Download on host" button
  → POST /api/update/install (allowed: package-only targets)
  → progress shows (no Cancel button: cancel stays 403)
  → manual view: "Downloaded to <path> on the host" — no Install / Show buttons
```

- **Edge:** host also has an auto target (e.g. curl CLI) → `canDownload=false` → phone keeps today's read-only notice "Update available — install from your computer".
- **Edge:** phone calls `/update/downloaded/open` directly → 403 `mobile_read_only`.

#### CUJ 3 — Headless Linux host

```
Remote browser clicks Install on a .deb with no DISPLAY/WAYLAND_DISPLAY on the host
  → daemon returns 422 cannot_open_on_host before spawning
  → dialog shows "Couldn't open it on the host computer — open the file there manually."
  → the sudo apt install '<path>' Copy command remains usable
```

### Data Model

| Entity | Field | Type | Constraints | Notes |
|--------|-------|------|-------------|-------|
| `DownloadedFile` (vst-types) | `version` | `String` | semver, no `v` | release the file belongs to |
| `DownloadedFile` | `kind` | `DownloadKind` (`"dmg"` \| `"deb"`) | — | drives copy + opener |
| `DownloadedFile` | `path` | `String` | absolute | final published path |
| `DownloadedFile` | `sha256` | `String` | 64 lowercase hex | from the signed manifest |
| `DownloadedFile` | `size` | `u64` | bytes | informational |
| `StateFile` (`update-state.json`) | `lastDownload` | `Option<DownloadedFile>` | `#[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]` | overwritten by each new package download; never auto-deleted |
| `InstallResult` | `downloaded` | `Option<DownloadedFile>` | `#[serde(default, skip_serializing_if = "Option::is_none")]` | this run's saved file |
| `InstallResult` | `deb_path` | unchanged | — | still set for `.deb` (older CLIs read it) |
| `UpdateStatus` | `downloaded` | `Option<DownloadedFile>` | `#[serde(default, skip_serializing_if = "Option::is_none")]` | = `lastDownload` filtered (Decision 6) |
| `UpdateCheckResponse` | `can_download` | `bool` | `#[serde(default)]` | Decision 8 |

- **Migration:** N — new optional fields only; older binaries drop `lastDownload` (lenient).

### API Contracts

```rust
// rust/vst-types/src/rest/update.rs — add after InstallResult (line 168)

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadKind { Dmg, Deb }

/// A release package the daemon saved into the host's downloads folder.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedFile {
    pub version: String,
    pub kind: DownloadKind,
    pub path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenDownloadedAction { Install, Reveal }

/// `POST /api/update/downloaded/open` body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDownloadedBody { pub action: OpenDownloadedAction }

// UpdateApiErrorCode (line 270): add named variants BEFORE the two #[serde(untagged)] ones
//   NoDownload, DownloadMissing, DownloadChanged, CannotOpenOnHost
// wire: "no_download" | "download_missing" | "download_changed" | "cannot_open_on_host"
```

```
POST /api/update/downloaded/open
  Auth:     any non-Mobile scope (Browser / Cli / Tauri / no-auth); Mobile → 403
  Request:  { "action": "install" | "reveal" }      (any other value → axum 422 JSON rejection)
  Response: 200 { "ok": true }
  Errors:   403 { error: "mobile_read_only" }
            404 { error: "no_download" }            no lastDownload, or its version is not newer than current
            409 { error: "download_missing", message }  not a regular file / symlink / outside the downloads dirs / bad name
            409 { error: "download_changed", message }  sha256 differs from the record
            422 { error: "cannot_open_on_host", message } no display (Linux), spawn error, non-zero exit, 10 s timeout, unsupported OS

POST /api/update/install        (changed scope only)
  Mobile token: allowed iff service.package_download_only() (Decision 8); else 403 mobile_read_only
  A Mobile-started install runs with InstallScope::PackagesOnly (targets other than dmg/deb removed)

GET /api/update/check          (changed shape only)
  + canDownload: bool = canInstall || (scope == Mobile && package_download_only())
```

```ts
// web-ui/src/api/types.ts — mirror (same commit as the Rust change)
export type DownloadKind = "dmg" | "deb";
export interface DownloadedFile { version: string; kind: DownloadKind; path: string; sha256: string; size: number; }
export type OpenDownloadedAction = "install" | "reveal";
// InstallResult += downloaded?: DownloadedFile
// UpdateStatus  += downloaded?: DownloadedFile
// UpdateCheckResponse += canDownload?: boolean   (optional: tolerate an older daemon)
// UpdateApiErrorCode += "no_download" | "download_missing" | "download_changed" | "cannot_open_on_host"
```

### Key Decisions

#### Decision 1: One shared save path for dmg and deb (`install/save.rs`)

- **Decision:** new `save_package(ctx, asset, kind, manifest, client, progress, cancel) -> Result<DownloadedFile, UpdateError>`; `manual.rs` is deleted. The dmg emits **no** `ManualStep`s anymore. The deb **keeps** emitting today's two steps (back-compat for older CLIs / web bundles), built by `save::deb_steps(path)`:
  - `ManualStep { kind: Command, text: format!("sudo apt install {}", path), url: None }` (unquoted, exactly as `manual.rs:121-125` today)
  - `ManualStep { kind: Text, text: DEB_RELAUNCH_TEXT /* "Then quit and relaunch vibe-station." */, url: None }`
- **Suppression (new UI + new CLI), keyed on `lastResult.debPath`** (the same run's result, so it never depends on the snapshot's staleness filter): when `debPath` is set, drop exactly those two steps before rendering or deciding state — command step whose `text == "sudo apt install " + debPath`, and the text step whose `text == "Then quit and relaunch vibe-station."` — because the `DownloadedFileBlock` / CLI deb block already prints the (quoted) command and relaunch line. One helper per side: web `isPackageStep(step, debPath?)` + `visibleManual(result)` in `updateView.ts`; CLI `fn is_package_step(step: &ManualStep, deb_path: Option<&str>) -> bool` in `update_install.rs`.
- **Rationale:** one owner for naming, `.part`, verify, publish, mode, quarantine; new-client instructions survive a restart because they derive from the persisted record — see Research § `Runtime.last_result`; old clients keep working off the steps.
- **Where:** `rust/vst-daemon/src/update/install/save.rs` (new), `install/mod.rs:254-281` and `:389-433`, delete `install/manual.rs`.

```rust
// Order matters: verify BEFORE the final name exists; reserve the name atomically, then replace
// our own empty placeholder. A pre-existing user file is never opened for writing.
pub async fn save_package(/* … */) -> Result<DownloadedFile, UpdateError> {
    let dir = &ctx.downloads_dir;
    sweep_stale_parts(dir);                                              // Decision 3b
    // (callers serialize installs via the update lock, so no live .part of ours exists here)
    let final_name = versioned_name(&asset.name, &ctx.latest);           // Decision 2
    let part = dir.join(format!(".{final_name}.part"));
    let sha = manifest.sha256_of(&asset.name).ok_or_else(missing_checksum)?;
    // download_verified: removes a stale .part, streams, checks sha256, deletes .part on any error
    download::download_verified(client, &asset.url, sha, asset.size.saturating_add(1_000_000),
                                &part, &cancel, &|p| progress(InstallStage::Downloading, p)).await?;
    progress(InstallStage::Verifying, 100);
    if kind == DownloadKind::Dmg { quarantine(&part); }                   // Decision 4, best effort
    let dest = publish_no_clobber(&part, dir, &final_name)              // Decision 3
        .inspect_err(|_| { let _ = std::fs::remove_file(&part); })?;
    set_mode_0644(&dest);
    Ok(DownloadedFile { version: ctx.latest.clone(), kind, path: abs(dest), sha256: sha.into(), size })
}
```

#### Decision 2: File name rule

- **Decision:** `versioned_name(asset_name, version) = format!("vibe-station-{version}-{rest}")` where `rest = asset_name.strip_prefix("vibe-station-").unwrap_or(asset_name)`.
  - `vibe-station-aarch64-apple-darwin.dmg` + `0.0.12-beta` → `vibe-station-0.0.12-beta-aarch64-apple-darwin.dmg`
  - `vibe-station_9.9.9_amd64.deb` (test fixture name) → `vibe-station-9.9.9-vibe-station_9.9.9_amd64.deb`
- **Rationale:** the user needs the version in the saved file; asset names are already constrained by the signed manifest charset (`install/manifest.rs` `valid_name`), so no `/` can appear.
- **Where:** `install/save.rs` `pub(crate) fn versioned_name`.

#### Decision 3: Collision handling + atomic publish (never overwrite)

- **Decision:** `publish_no_clobber(part, dir, name)`: for `i in 0..=99`, candidate = `name` (i=0) or `"{stem} ({i}).{ext}"` where `ext` = text after the LAST `.` (`dmg`/`deb`). Per candidate:
  1. **Primary — hard link:** `std::fs::hard_link(part, candidate)` → `Ok` ⇒ `remove_file(part)` (ignore its error) and return `candidate`; `ErrorKind::AlreadyExists` ⇒ next `i`; any other error (filesystem without hard links: `Unsupported`, `EPERM`, `EXDEV`, …) ⇒ go to step 2 for THIS candidate.
  2. **Fallback — placeholder + rename:** `OpenOptions::new().write(true).create_new(true).open(candidate)` (`AlreadyExists` ⇒ next `i`; other error ⇒ `WriteFailed`), drop the handle, then `std::fs::rename(part, candidate)`; on rename `Err` ⇒ `remove_file(candidate)` (our own empty placeholder) and return `WriteFailed` — never leave an empty file under the final name.
  - All 100 taken → `install_err(UpdateReason::WriteFailed, "too many copies of <name> in <dir>")`.
  - The caller (`save_package`) removes `part` on any `Err`.
- **Rationale:** `hard_link` fails atomically on an existing name and publishes the full file in one step (no empty-file window); the fallback only ever replaces the placeholder we created; `.part` and final live in the same dir → same filesystem.
- **Where:** `install/save.rs` `pub(crate) fn publish_no_clobber`, `pub(crate) fn candidate_name(name, i)`, plus a private `fn publish_via_placeholder(part, candidate) -> io::Result<bool /* false = AlreadyExists */>` so the fallback is unit-testable on its own.

#### Decision 3b: Sweep stale `.part` files

- **Decision:** `fn sweep_stale_parts(dir: &Path)` at the start of `save_package`: `read_dir(dir)` (error ⇒ return); for each entry whose file name starts with `.vibe-station-` and ends with `.part`, whose `symlink_metadata` is a regular file (never a symlink/dir), AND whose `modified()` is older than `STALE_PART_AGE = Duration::from_secs(3600)` (`SystemTime::now().duration_since(mtime)` ≥ 1 h; an mtime error or a future mtime ⇒ keep), `remove_file` it (ignore errors; `tracing::debug!` the name only).
- **Rationale:** a daemon killed mid-download leaves `.vibe-station-<ver>-….part` in `~/Downloads`; `prepare_dest` (`download.rs:280-299`) only clears the same-version name. Installs are serialized by the `<vst_home>/.update.lock` (`service/ops.rs:102`); the 1 h age floor is a second guard (a live download writes its part continuously, so its mtime is always fresh — e.g. a second daemon with another `vst_home` sharing `~/Downloads`).
- **Where:** `install/save.rs`.

#### Decision 4: macOS quarantine xattr

- **Decision:** on macOS only (`cfg!(target_os = "macos")`), run `/usr/bin/xattr -w com.apple.quarantine "0081;<unix secs as 8 lowercase hex>;vibe-station;" <part>` via `exec::run_status` with a 5 s timeout; failure → `tracing::warn!(err = %e, "quarantine xattr failed")`, not fatal.
- **Rationale:** a browser download carried quarantine so Gatekeeper assesses the dmg on open (`docs/UPDATE.md:26`); we keep that property; the file is already signature-verified so a failure here is not a security regression.
- **Where:** `install/save.rs` `fn quarantine(path: &Path)`.

#### Decision 5: Downloads dir is injected, never read from process HOME inside `install`

- **Decision:** `InstallCtx` gains `pub downloads_dir: PathBuf`; `save::downloads_dir(home: &Path, vst_home: &Path) -> PathBuf` returns `home/Downloads` if `is_dir()`, else `vst_home/downloads`. The service fills it from `self.env.home()` (the `DetectEnv` seam, `detect.rs:17`); tests pass a tempdir.
- **Rationale:** the old `deb_download` used `std::env::var("HOME")`, so tests wrote into the developer's real `~/Downloads` — see Research § `manual.rs:59-136`.
- **Where:** `install/mod.rs:43-61` (field), `service/ops.rs:124-141` (`install_ctx`), `install/preflight.rs:176`, `tests/update_install_flow.rs:118` (literals).

#### Decision 6: Persisted record + filtered snapshot

- **Decision:** `finish_install` (Ok branch, `service/ops.rs:228-237`) sets `s.last_download = outcome.result.downloaded.clone()` when `Some`. One shared predicate, used by BOTH the snapshot and the open route:
  ```rust
  // service/mod.rs (pub(crate), so opener.rs/ops.rs reuse it)
  pub(crate) fn download_is_current(d: &DownloadedFile, current: &str, latest_seen: Option<&LatestSeen>) -> bool {
      update_available(current, &d.version)
          && latest_seen.is_some_and(|l| l.version == d.version)   // a newer release makes an older file stale
  }
  ```
  `build_snapshot` (fn starts `service/mod.rs:325`, `UpdateStatus` literal at `:354`) sets `downloaded: s.last_download.clone().filter(|d| download_is_current(d, &self.current_version, s.latest_seen.as_ref()) && is_regular_file(Path::new(&d.path)))` where `is_regular_file` = `std::fs::symlink_metadata(p).map(|m| m.file_type().is_file()).unwrap_or(false)`.
- **Rationale:** survives restart (user decision 3); a deleted file, an already-applied update, or a newer release (0.0.12 downloaded, 0.0.13 now latest) hides the buttons without any write — otherwise the title would say "Update to v0.0.13" while Install opened the 0.0.12 dmg.
- **Where:** `state.rs:52-91` (`LatestSeen` at `:68`) + `Default` at `:125-138`, `service/mod.rs`, `service/ops.rs`.

#### Decision 7: Open route acts only on the recorded file, after integrity checks

- **Decision:** `UpdateService::open_downloaded(action) -> Result<(), (UpdateApiErrorCode, Option<String>)>` (in `service/ops.rs`) clones `last_download`, then on `spawn_blocking` runs `opener::verify(rec, &allowed_dirs, current)` then `opener::open_argv(action, rec.kind, path, os)` then `exec::run_status(prog, args, 10 s)`.
- **Checks, in order** (all in `opener::verify`):
  1. record present AND `download_is_current(rec, current, latest_seen)` (Decision 6) → else `NoDownload`
  2. `symlink_metadata(path)` is a regular file (not symlink, not dir) → else `DownloadMissing`
  3. `canonicalize(path.parent())` ∈ `{canonicalize(home/Downloads), canonicalize(vst_home/downloads)}` (skip entries that fail to canonicalize) → else `DownloadMissing`
  4. file name starts with `vibe-station-{rec.version}-` and ends with `.dmg` (kind Dmg) / `.deb` (kind Deb) → else `DownloadMissing`
  5. streamed sha256 (64 KiB buffer, `ring::digest::SHA256` as in `download.rs`) == `rec.sha256` → else `DownloadChanged`
- **Linux display gate:** before spawning on Linux, if both `DISPLAY` and `WAYLAND_DISPLAY` are unset/empty (via `self.env.var`) → `CannotOpenOnHost` "no graphical session on the host".
- **Argv (absolute path, no shell, no `--`):**

| OS | install | reveal |
|----|---------|--------|
| macOS | `/usr/bin/open <path>` | `/usr/bin/open -R <path>` |
| Linux | `xdg-open <path>` | `xdg-open <parent dir>` |
| other | `CannotOpenOnHost` | `CannotOpenOnHost` |

- **Rationale:** no client-supplied path can reach the opener; re-hashing stops a swapped file being launched; the timeout keeps a hung opener from pinning a blocking thread.
- **Accepted risks:** (a) a hash→open race exists, but only a process running as the same user can swap the file in that window — and such a process can already do anything the user can; (b) phones receive the host's absolute path (incl. the username) in `UpdateStatus.downloaded.path`, the same trust level that already lets a phone read worktree paths.
- **Where:** `rust/vst-daemon/src/update/opener.rs` (new), `exec.rs` (new `run_status`), `service/ops.rs`, `routes.rs`.

```rust
// exec.rs — new; same spawn/poll/kill shape as run_first_line (exec.rs:15-50) but reports status
pub(crate) fn run_status(prog: &Path, args: &[std::ffi::OsString], timeout: Duration) -> Result<(), String> {
    // stdin/stdout/stderr = Stdio::null(); poll try_wait every 20 ms;
    // Ok(Some(st)) if st.success() => Ok(()), Ok(Some(st)) => Err(format!("exited with {st}")),
    // elapsed >= timeout => kill + wait, Err("timed out after {timeout:?}"), spawn Err(e) => Err(e.to_string())
}
```

#### Decision 8: Phone scope = package-only downloads

- **Decision:** `UpdateService::package_download_only(&self) -> bool` = detected targets non-empty AND none has `auto == true` AND at least one has method `Dmg` or `Deb`. Routes: `can_download = can_install || (is_mobile && package_download_only())`; `handle_install` replaces `require_mutating_scope` with `require_install_scope(payload, &state.update)` (Mobile allowed iff `package_download_only()`). A Mobile-started install calls `start_install_with(StartedBy::Ui, InstallScope::PackagesOnly)`; `drive_install` then does `ctx.targets.retain(|t| matches!(t.method, InstallMethod::Dmg | InstallMethod::Deb))` after `install_ctx()`.
- **Rationale:** a download into `~/Downloads` is low risk; the scope guard is re-applied after `redetect()` so a phone can never trigger a binary replace even if detection changes mid-flight.
- **Where:** `routes.rs:26-105`, `service/ops.rs:149-223` (`start_install` keeps its signature and delegates to `start_install_with(by, InstallScope::Full)`).

#### Decision 9: Error codes are route-level `UpdateApiErrorCode` variants, not `UpdateReason`s

- **Decision:** add `NoDownload`, `DownloadMissing`, `DownloadChanged`, `CannotOpenOnHost` to `UpdateApiErrorCode` only.
- **Rationale:** adding an `UpdateReason` forces matching copy in `errorRecovery.tsx` and `update_install.rs::error_lines` (`vst-types/src/rest/update.rs:46-49`); these errors never come from an install, and `Unknown(String)` keeps older clients parsing.
- **Where:** `rust/vst-types/src/rest/update.rs:268-282`, `web-ui/src/api/types.ts:119-127`.

#### Decision 10: UI derives package instructions from `status.downloaded`

- **Decision:** new `DownloadedFileBlock` renders path + per-kind steps + (deb) command; `ManualStepsBlock` loses its dmg/deb branches (keeps generic text/open_url list, Updated / Not updated lists, curl command steps); `dialogState` returns `"manual"` when `status.downloaded` is set (after the `error` check).
- **Copy (exact strings):**
  - dmg steps: `"Install opens the disk image."` · `"Quit vibe-station (Cmd+Q), then drag vibe-station to Applications (Replace)."` · `"Relaunch vibe-station (if macOS blocks it: System Settings → Privacy & Security → Open Anyway)."`
  - deb steps: command `sudo apt install '<path>'` (single-quote shell escaping: `'` → `'\''`) · `"Install opens it in this computer's software installer, if it has one."` · `"Then quit and relaunch vibe-station."`
  - path line, canInstall: `Saved to <code>{path}</code>` · phone: `Downloaded to <code>{path}</code> on the host`
  - sub-heading: dmg `"macOS app — downloaded and verified ✓"` · deb `".deb package — downloaded and verified ✓"`
  - buttons: `"Install"` (busy `"Opening…"`), `"Show in Finder"` (dmg) / `"Show in folder"` (deb), `"Download again"`
- **Where:** `web-ui/src/components/update/{DownloadedFileBlock,ManualUpdateView,ManualStepsBlock}.tsx`, `updateView.ts:30-35,146-166`.

#### Decision 11: CLI consent + output

- **Decision:** `gate` treats a dmg target like a deb (consent unless `--yes`); `print_done` prints `Downloaded and verified <path>` once (from `r.downloaded`, else `r.deb_path`), then for dmg `  To install: open '<path>'` + the three dmg steps, for deb `To finish: sudo apt install '<path>'` + `  Then quit and relaunch vibe-station.`; the `open_browser_url` dmg path is deleted.
- **Where:** `rust/vst-cli/src/commands/update_install.rs:170-221`, `:259-267`.

#### Decision 12: Implementation deviations (recorded during implementation)

- **Commits:** the phase `*.C` items committed only the plan checklist (`.vibekit/feature-plans/**`). Source stays uncommitted for the single squashed commit, as the implementer brief required.
- **2.T8 coexist test:** the plan assumed the second half reuses the Downloads dir, but `f2` is a fresh fixture. The test instead runs a second install on the SAME fixture and asserts the ` (1).dmg` suffix. For `f2` it asserts the un-suffixed name.
- **CLI dmg output (Decision 11):** prints `To install: open '<path>'` plus TWO steps (Quit/drag, Relaunch). The UI-only `"Install opens the disk image."` has no meaning in a terminal, so the `open` command replaces it.
- **`ManualStepsBlock.test.tsx`:** its deb test was rewritten to "drops the daemon's legacy deb steps" (not listed in the plan), because 5.7 removes the deb branch it pinned.
- **Blocking work:** quarantine, publish and chmod run in one `spawn_blocking` (`save::finish_blocking`). `exec::run_status` shares a new `spawn_retrying` (ETXTBSY) helper with the existing exec path.
- **Route tests:** the 403/mobile tests pin detection (`set_detected_for_tests`), so they do not depend on how the test host was installed.
- **Docs:** `docs/UPDATE.md`'s "Mobile tokens are read-only" now notes the package-only download exception.
- **Local env note (not a code change):** a shell inheriting `VST_HOSTED_BY=tauri` (e.g. an agent spawned by the Tauri app) fails the pre-existing `test_daemon_restart_route_flows`. Run the gate with `env -u VST_HOSTED_BY`; CI does not set it.
- **7.5 (optional Docker gate):** not run. The native gate (7.1-7.4) is green.
- **7.T2:** `git status` has no stray files, but `~/Downloads/test-pkg.deb` exists (16 B, `fake-deb-content`, mtime 2026-12-08 10:19). That predates this work and the gate run left it untouched. It matches the deleted `install/manual.rs` test on `main`, whose tests wrote to the real `~/Downloads` via `HOME`. The new tests use temp dirs only. The file was left in place for the owner to delete, so this item stays unticked.
- **`canOpen` added (verify-fix round 1, R1F-01):** QR pairing mints Browser tokens, so Mobile scope alone cannot identify a phone (R1V-01). `UpdateCheckResponse.canOpen` (`#[serde(default)]`) = `canInstall && !is_remote_parts(...)` (the same rules as `server::is_remote_request`: `cf-connecting-ip`, non-loopback peer, Mobile scope, non-local `Origin`), plus, in the update wrapper only, any non-loopback `X-Forwarded-For` entry (R2V-04: same-host reverse proxies); the UI gates Install / Show on it, and `POST /update/downloaded/open` returns 403 `cannot_open_on_host` for a remote caller. Skip / Download again keep their `canInstall` / `canDownload` gates.
- **Off-host step copy (R1F-03):** Decision 10's first step assumes the Install button. Off the host it reads "On the host computer, open the disk image." (dmg) / "On the host computer, open it in the software installer or run the command above." (deb); the other steps and the on-host strings are unchanged.
- **5.T3 / "Not updated" (R1F-05):** `ManualStepsBlock` omits targets whose method equals `status.downloaded.kind` (they are what `DownloadedFileBlock` explains), so the view is the same before and after a daemon restart. 5.T3 and the coexistence test no longer expect the dmg/deb target under "Not updated"; the coexistence test asserts a non-package (curl) target is still listed.
- **Code review round (Opus) fixes:**
  - **(1) Opener:** Linux uses `/usr/bin/xdg-open` by absolute path (`opener::XDG_OPEN`). The 10 s `run_status` kill-on-timeout is replaced by `exec::launch` with `OPEN_GRACE` = 2 s:
    - a non-zero exit or spawn error inside the grace period is `cannot_open_on_host`;
    - a zero exit, or a launcher still running after it, counts as opened;
    - a still-running child is reaped on a detached thread and never killed.
  - **(2) Phone re-download:** `InstallCtx.reuse_download` (new field). For a `PackagesOnly` install, `drive_install` sets it to the recorded download when that record still passes `opener::verify`. `run_install` then skips the download for that kind and reports the record again. A full-scope "Download again" still downloads.
  - **(3) Off-host rule:** `forwarded_off_host` moved into `server.rs` behind `pub fn is_off_host` (= `is_remote_parts` || X-Forwarded-For). Its table test moved to `server/remote_parts_tests.rs`, `routes::is_remote` calls it, and `update/routes_tests.rs` was deleted.
  - **(4) Shared compat text:**
    - `install/save.rs` now owns `DEB_RELAUNCH_TEXT`, `deb_install_command`, `dmg_downloaded_text` and `is_package_step(step, &InstallResult)`; `deb_steps` / `dmg_steps` use them.
    - They are re-exported from `vst_daemon::update`; the CLI imports them and its local copies are gone.
    - The web UI's `isPackageStep(step, {debPath, downloaded})` mirrors the same rule. It cannot import Rust, so it stays a mirror, documented in its doc comment.
  - **(5) CLI `OpenUrl`:** prints `"  {text}: {url}"`. `print_done` is split into a testable `done_lines`.
  - **(6) Dmg compat step:** a saved dmg now emits one text step, `Downloaded and verified {path}`, for older clients. The CLI and web UI drop it by exact text, keyed on the run's own `downloaded`, like deb.
  - **(7) `canOpen`:** also needs `UpdateService::can_open_on_host()` (`opener::host_open_blocker`: macOS yes; Linux only with `DISPLAY`/`WAYLAND_DISPLAY`; other OSes no). `open_downloaded` checks the blocker before `verify`, so it doesn't hash first.
    - `update_routes.rs`'s `mock_service` now uses `with_env_for_tests` with `DISPLAY=:0`. That makes it hermetic: there is no real-`HOME` detection, and `canOpen` doesn't depend on the CI host's display.
  - **(8) Phone cancel:** kept as is (cancel needs full scope) and documented in `docs/UPDATE.md`.
  - **(9) `.part` name:** now `.{final}.{pid}.part` (`save::part_name`); the stale sweep still matches it.
  - **Tests added/adjusted:**
    - `exec::launch_*`, `opener::host_open_blocker_per_os`, the updated `open_argv_per_os`
    - `save::part_name_carries_the_pid_and_is_swept`, `save::package_steps_match_only_this_runs_package`
    - `update_install_flow::reuse_download_skips_the_package_download`, plus the compat-step assertion in the coexist test
    - `remote_parts_tests::forwarded_for_table`
    - CLI unit tests `deb_compat_steps_print_once_with_the_quoted_command`, `dmg_compat_step_is_dropped_and_printed_once`, `open_url_step_keeps_its_url`; the dmg integration test now sends the compat step and asserts the path prints once
    - web: `updateView.test.ts` (dmg compat filter, dialog state) and `UpdateDialog.test.tsx` (compat step not rendered)
  - **Not covered by a test:** the service-level `PackagesOnly` → `verified_download` wiring. It is covered at the `run_install` level only, because a phone-scoped end-to-end needs a mock GitHub plus an existing verified file.
- **Code review round 2 (Opus) fixes:**
  - **(1) Tauri capabilities:** `tauri.conf.json` `app.security.capabilities` is now `["default", "project-windows"]`; with the list set, Tauri enables only the named capabilities, so `project-windows.json` was inert before.
  - **(2) Collision suffix:** ` (n)` replaced by `-<n+1>` before the extension (`name`, `<stem>-2.<ext>` … `<stem>-100.<ext>`), so the unquoted compat `sudo apt install <path>` stays runnable. Supersedes Requirement 4's ` (1)` wording and the ` (1)` notes in 2.T2/2.T3/2.T5/2.T8.
  - **(3) `ManualStep.compat`:** `#[serde(default, skip_serializing_if = "Not::not")] compat: bool`, mirrored as `compat?: boolean`. `deb_steps`/`dmg_steps` set it; the CLI and web UI filter on it. Exact-text matching (`is_package_step`, `isPackageStep`) is removed, superseding Decision 1's suppression rule and review-round (4)/(6)'s exact-text keys. **Deviation:** the CLI no longer renders a deb block from `debPath` when `downloaded` is absent; an older daemon's result (no `downloaded`, no `compat`) prints its steps as sent, unquoted, until it restarts. Keeping the `debPath` fallback would have needed text matching again to avoid printing the command twice. Removal timeline (compat steps + `debPath`) is in `docs/UPDATE.md`.
  - **(4) `DownloadKind::Unknown`:** `#[serde(other)]` variant (TS: `| (string & {})`). Clients show only the path (no command, steps, Install/Show); `opener::verify` returns `NoDownload` for it.
  - **(5) `not_on_host`:** new 403 code for a remote caller of `downloaded/open` (copy "Open it from the host computer."); `cannot_open_on_host` is the 422 only.
  - **(6) `exec.rs`:** one `wait_until(child, deadline) -> io::Result<Option<ExitStatus>>` poll loop shared by `run_status`, `launch` and `run_first_line`; `run_first_line` now spawns through `spawn_retrying`.
  - **(7) `ops.rs`:** `verify_recorded()` is the one lock-copy + `spawn_blocking(opener::verify)` path; `verified_download` and `open_downloaded` call it. `open_argv` now runs before the blocking launch task (pure, no I/O).
  - **(8)** "mirrors" comments on both dmg step copies (CLI `DMG_STEPS`, web `DMG_STEPS`).
  - **(9)** The `done_lines` comment states that against an older daemon the CLI prints its dmg URL instead of opening a browser.
  - **(10) Exact asset match:** `dmg_asset`/`deb_asset` match only the platform's exact asset name (no `*.dmg`/`*.deb` fallback). **Deviation:** `InstallCtx.package_platform: &'static str` (production: `platform_key()`) picks the platform for package lookup, because the integration tests relied on the fallback (`vibe-station_9.9.9_amd64.deb`, and a dmg on a Linux host); they now pin `linux-x86_64` / `macos-aarch64` so both kinds run on any host. New test `other_arch_package_is_not_picked`.
- **7.6 manual Mac check:** skipped. No release newer than the running build exists to download, and no native daemon may be started from this agent. Do this check in the PR.

---

## Risks / Open Questions

| # | Question | Notes |
|---|----------|-------|
| 1 | **Does `xdg-open` return promptly?** | Usually yes (forks the handler); a handler that blocks >10 s yields `cannot_open_on_host` though the app may have opened — acceptable, copy says "open manually" |
| 2 | **Older CLI + new daemon, dmg-only** | Old CLI skips consent and sees no `open_url` step → it downloads silently and prints only text; acceptable (file lands in Downloads, nothing replaced) |
| 3 | **Quarantine string format** | `0081;<hex>;vibe-station;` — verify manually once with `xattr -p com.apple.quarantine <file>` and opening the dmg on a Mac (Phase 7 manual check) |
| 4 | **Re-hashing a ~100 MB dmg per click** | ~0.3 s on spawn_blocking; acceptable |
| 5 | **Disk full mid-download** | `download_verified` deletes `.part` and returns the existing `disk_full`/`write_failed` mapping; unchanged |
| 6 | **Older CLI + new daemon, deb** | Covered: the daemon still emits the `sudo apt install <path>` + relaunch steps (Decision 1), so an older CLI prints them as today; new clients suppress them via `isPackageStep` / `is_package_step` |
| 7 | **Stale web tab (old bundle) + new daemon, dmg** | Old bundle sees `manual=[]`, `updated=[]` and no dmg link → falls back to "available"; each click re-downloads a ` (1)`, ` (2)` copy. Accepted: a reload fixes it; files are never overwritten. The deb flow is unaffected (steps still emitted) |
| 8 | **Saved package goes unrecorded on a mixed failure** | curl+dmg coexist: the dmg saves fine but the CLI replace fails → `run_install` returns `Err`, `finish_install` never sets `lastDownload`, a retry creates ` (1)`. Accepted (rare; the file is still in Downloads) |
| 9 | **Progress bar restarts** | In a coexist install the auto assets go Downloading 0→100, then the package goes 0→100 again. Accepted (stage label stays "Downloading"); no scaling |
| 10 | **Hash→open race / host path on phones** | See Decision 7 § Accepted risks |

---

## Implementation Phases

**Global rules for the implementer:**
- Throttle cargo: always `nice -n 10 cargo … -j 4` (or `CARGO_BUILD_JOBS=4`) from `rust/`. Never start, stop or kill any `vst-daemon` (a developer Tauri daemon may be running); never `pkill`/`killall`.
- If a build fails in a way unrelated to your edit, run `cargo clean -p <crate>` once before debugging code.
- Commit at the end of each phase on the current branch with the message given; no `Co-Authored-By` or "Generated with" lines. Commit ONLY files listed in that phase.
- Clippy gate flags (same as `rust/scripts/rust-gate.sh:16`) are written out in full in every clippy command below; copy the commands verbatim (no shell variable — zsh would not word-split one).
- Cargo test filters: cargo takes ONE positional filter before `--`; for several, put them after `--` (e.g. `cargo test -p vst-daemon --lib -- update::install update::exec`).

---

### Phase 1 — Wire types + state field (Rust + TS mirror)

- [x] **1.1** `rust/vst-types/src/rest/update.rs`: add `DownloadKind`, `DownloadedFile`, `OpenDownloadedAction`, `OpenDownloadedBody` after `InstallResult` (line 168) exactly as in API Contracts.
- [x] **1.2** Same file: `InstallResult` (`:162-168`) += `#[serde(default, skip_serializing_if = "Option::is_none")] pub downloaded: Option<DownloadedFile>`.
- [x] **1.3** Same file: `UpdateStatus` (`:192-227`) += `#[serde(default, skip_serializing_if = "Option::is_none")] pub downloaded: Option<DownloadedFile>` (after `last_result`).
- [x] **1.4** Same file: `UpdateCheckResponse` (`:230-235`) += `#[serde(default)] pub can_download: bool` (doc: "true when this caller may start a download; Mobile only for package-only targets").
- [x] **1.5** Same file: `UpdateApiErrorCode` (`:270-282`) += `NoDownload, DownloadMissing, DownloadChanged, CannotOpenOnHost` placed before `InvalidVersion`'s following `#[serde(untagged)]` variants.
- [x] **1.6** Fix every struct literal the new fields break: `rust/vst-daemon/src/update/install/mod.rs:455` (`downloaded: None` for now), `service/mod.rs:354` (`downloaded: None` for now), `routes.rs:50` (`can_download: can_install` for now). Run `cd rust && nice -n 10 cargo check -j 4 --workspace --all-targets` and fix any other literal it reports.
- [x] **1.7** `rust/vst-daemon/src/update/state.rs`: `StateFile` (`:52-91`) += `#[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")] pub last_download: Option<DownloadedFile>`; `Default` (`:125-138`) += `last_download: None`; import `DownloadedFile` from `vst_types::rest::update`.
- [x] **1.8** `web-ui/src/api/types.ts`: mirror per API Contracts — add `DownloadKind`, `DownloadedFile`, `OpenDownloadedAction`; `InstallResult` (`:180-185`) += `downloaded?: DownloadedFile`; `UpdateStatus` (`:188-210`) += `downloaded?: DownloadedFile`; `UpdateCheckResponse` (`:213-216`) += `/** absent from an older daemon */ canDownload?: boolean`; `UpdateApiErrorCode` (`:119-127`) += the 4 codes.

**Verify phase 1:**
- [x] **1.T1** Unit — new `rust/vst-types/tests/update_download_wire.rs`: (a) `UpdateStatus` JSON without `downloaded` parses with `downloaded == None`; (b) `DownloadedFile{kind: Dmg,…}` serializes to `{"version":…,"kind":"dmg","path":…,"sha256":…,"size":…}` and round-trips; (c) `UpdateCheckResponse` JSON without `canDownload` parses with `can_download == false`; (d) `{"action":"reveal"}` parses to `OpenDownloadedAction::Reveal`; (e) `UpdateApiError::new(UpdateApiErrorCode::CannotOpenOnHost)` serializes to `{"error":"cannot_open_on_host"}` and `{"error":"download_changed"}` parses to `DownloadChanged`.
- [x] **1.T2** Unit — `rust/vst-daemon/src/update/state.rs` tests module: a state file JSON with `"lastDownload": {"bogus": 1}` loads with `last_download == None` and other fields intact; a valid `lastDownload` round-trips through `StateStore::save` + load.
- [x] **1.T3** Commands:
  - `cd rust && nice -n 10 cargo test -j 4 -p vst-types --test update_download_wire && nice -n 10 cargo test -j 4 -p vst-types --lib rest::update`
  - `cd rust && nice -n 10 cargo test -j 4 -p vst-daemon --lib update::state`
  - `cd rust && nice -n 10 cargo clippy -j 4 -p vst-types -p vst-daemon --all-targets --all-features -- -D clippy::correctness -D clippy::suspicious -D clippy::complexity -D clippy::perf && cargo fmt --all --check`
  - `pnpm typecheck` (repo root)
- [x] **1.C** Commit: `feat(update): wire types for in-app package downloads`

---

### Phase 2 — Shared save path (`install/save.rs`) + run_inner wiring

- [x] **2.1** `rust/vst-daemon/src/update/exec.rs`: add `pub(crate) fn run_status(prog: &Path, args: &[OsString], timeout: Duration) -> Result<(), String>` per Decision 7 snippet (reuse the ETXTBSY retry loop from `run_first_line`).
- [x] **2.2** `rust/vst-daemon/src/update/install/mod.rs`: `InstallCtx` (`:43-61`) += `pub downloads_dir: PathBuf` (doc: "where dmg/deb packages are saved; resolved by the caller"); `InstallOutcome` unchanged; `pub mod save;` replaces `pub mod manual;` (`:13`).
- [x] **2.3** New `rust/vst-daemon/src/update/install/save.rs` with:
  - `pub fn downloads_dir(home: &Path, vst_home: &Path) -> PathBuf` (Decision 5; empty `home` → fallback)
  - `pub(crate) fn versioned_name(asset_name: &str, version: &str) -> String` (Decision 2)
  - `pub(crate) fn candidate_name(name: &str, i: u32) -> String` (`i == 0` → `name`; else insert ` (i)` before the last `.`; no `.` → append ` (i)`)
  - `pub(crate) fn publish_no_clobber(part: &Path, dir: &Path, name: &str) -> Result<PathBuf, UpdateError>` (Decision 3: `hard_link` first, placeholder + rename fallback)
  - `fn publish_via_placeholder(part: &Path, candidate: &Path) -> io::Result<bool>` (Decision 3 step 2; `Ok(false)` = name taken; removes its own placeholder on rename failure)
  - `fn sweep_stale_parts(dir: &Path)` (Decision 3b)
  - `pub(crate) const DEB_RELAUNCH_TEXT: &str = "Then quit and relaunch vibe-station.";` + `pub(crate) fn deb_steps(path: &str) -> Vec<ManualStep>` (Decision 1; same two steps `manual.rs:121-131` emits today)
  - `fn quarantine(path: &Path)` (Decision 4; no-op off macOS)
  - `pub async fn save_package(ctx: &InstallCtx, asset: &AssetRef, kind: DownloadKind, manifest: &Manifest, client: &reqwest::Client, progress: &(dyn Fn(InstallStage, u8) + Send + Sync), cancel: Arc<CancelToken>) -> Result<DownloadedFile, UpdateError>` (Decision 1 snippet; create `downloads_dir` with `DirBuilder` mode 0o700 recursive if missing → `WriteFailed` on error; `size` = `std::fs::metadata(dest).len()`; `path` = `std::fs::canonicalize(dest)` or `dest`)
  - module doc comment explaining the sweep → `.part` → verify → quarantine → publish (hard link, else reserve + rename) order.
- [x] **2.4** Delete `rust/vst-daemon/src/update/install/manual.rs` (its `dmg_steps`/`deb_download` are replaced).
- [x] **2.5** `install/mod.rs:254-281`: replace the deb-only block with a package block: build `pkgs: Vec<(DownloadKind, &AssetRef)>` from manual targets (dedupe by kind; `Dmg` → `dmg_asset(&ctx.assets)`, `Deb` → `deb_asset(&ctx.assets)`); if non-empty and `manifest.is_none()`, fetch it with `download::fetch_verified_manifest` (same args as today); call `save::save_package` for each; keep the result as `downloaded: Option<DownloadedFile>` (last one wins — a platform has at most one package kind).
- [x] **2.6** `install/mod.rs:389-452`: the `Dmg` arm pushes **no** steps when the dmg was downloaded; the `Deb` arm pushes `save::deb_steps(&downloaded.path)` (unchanged wire output for old clients, Decision 1); set `handled_*` as today; when the asset is missing keep the existing `"Update {} ({}) manually."` text step; `deb_path = downloaded.filter(kind == Deb).map(|d| d.path.clone())`; `InstallResult { …, deb_path, downloaded }`.
- [x] **2.7** Add `downloads_dir` to the other `InstallCtx` literals: `install/preflight.rs:176` (`vst_home.join("downloads")`), `service/ops.rs:124` (`save::downloads_dir(&self.env.home(), self.store.dir())`), `rust/vst-daemon/tests/update_install_flow.rs:118` (`t.path().join("Downloads")`, created with `create_dir_all`).

**Verify phase 2:**
- [x] **2.T1** Unit — `save.rs` tests: `versioned_name("vibe-station-aarch64-apple-darwin.dmg","0.0.12-beta") == "vibe-station-0.0.12-beta-aarch64-apple-darwin.dmg"`; `versioned_name("vibe-station_9.9.9_amd64.deb","9.9.9") == "vibe-station-9.9.9-vibe-station_9.9.9_amd64.deb"`.
- [x] **2.T2** Unit — `save.rs`: `candidate_name("a-1.0-x.dmg", 0) == "a-1.0-x.dmg"`, `(…, 2) == "a-1.0-x (2).dmg"`, `("noext", 1) == "noext (1)"`.
- [x] **2.T3** Unit — `save.rs`: `publish_no_clobber` with an existing `name` (content `b"user"`) and `name (1)` → returns `… (2).dmg`, the two pre-existing files are byte-unchanged, the `.part` no longer exists, the published file holds the part's bytes.
- [x] **2.T3b** Unit — `save.rs` fallback path: `publish_via_placeholder(part, candidate)` with a free candidate → `Ok(true)`, candidate holds the part's bytes, part gone; with an existing candidate → `Ok(false)` and that file byte-unchanged; with `part` that does not exist (rename fails) → `Err` AND `candidate` does not exist afterwards (no empty placeholder left).
- [x] **2.T3c** Unit — `save.rs`: `sweep_stale_parts` on a dir holding `.vibe-station-1.0-x.dmg.part` (file), `.vibe-station-old.deb.part` (file), `.vibe-station-link.part` (symlink to a file outside the dir), `keep.part`, `vibe-station-1.0-x.dmg` — all aged 2 h via `std::fs::File::options().write(true).open(p)?.set_modified(SystemTime::now() - Duration::from_secs(7200))` (std ≥ 1.75; for the symlink age its target) — plus `.vibe-station-fresh.dmg.part` (just written, mtime now) → only the two OLD regular `.vibe-station-*.part` files are removed; the fresh part, the symlink, its target, `keep.part` and the published file all remain.
- [x] **2.T4** Unit — `save.rs`: `downloads_dir` returns `home/Downloads` when it exists, `vst_home/downloads` when it does not, and when `home` is empty.
- [x] **2.T5** Unit — `save.rs` (`#[tokio::test]`, mockito + `signature::test_support` exactly like the old `manual.rs:172-251` test; `ctx.downloads_dir = <tmp>/Downloads`, never the real HOME): `save_package` for a deb → file at `<tmp>/Downloads/vibe-station-1.2.3-test-pkg.deb`, bytes equal, mode `0o644`, no `.part` left, returned `sha256` equals the manifest entry; a second call with a pre-existing file of that name → `… (1).deb` and the first file unchanged. `deb_steps("/x/y.deb")` returns exactly `[Command "sudo apt install /x/y.deb", Text DEB_RELAUNCH_TEXT]`.
- [x] **2.T6** Unit — `save.rs`: sha mismatch (manifest lists other bytes) → `Err` with `UpdateReason::ChecksumMismatch`, no `.part` and no final file in the dir.
- [x] **2.T7** Unit — `exec.rs` tests: `run_status("/bin/sh", ["-c","exit 0"])` is `Ok`; `exit 3` is `Err`; `sleep 5` with a 200 ms timeout is `Err` containing `timed out` and returns in < 2 s.
- [x] **2.T8** Integration — `rust/vst-daemon/tests/update_install_flow.rs`: generalise `fixture_ver`'s `deb: Option<usize>` into `pkgs: &[(&'static str, &'static [u8], usize)]` (name, body, HTTP status; each listed in the manifest and mocked at `/itest/<name>`); add `const DMG_NAME: &str = "vibe-station-aarch64-apple-darwin.dmg"; const DMG_BODY: &[u8] = b"dmgbytes";`. Rewrite `curl_and_dmg_coexist_replaces_cli_and_flags_app_restart_if_in_bundle` (`:274-333`) to serve the dmg via the fixture and assert: `out.result.downloaded.as_ref().unwrap().path` ends with `vibe-station-9.9.9-aarch64-apple-darwin.dmg`; that file exists under the fixture's `Downloads` dir; `out.result.manual` has no `OpenUrl` step; the existing `updated.len()` / `pending_restart` assertions still hold. **Note:** this test's second half (boot exe inside the `.app`) runs the install again into the same fixture `Downloads` dir, so that run's file is `vibe-station-9.9.9-aarch64-apple-darwin (1).dmg` — assert the un-suffixed name only on the FIRST outcome, and on the second assert `ends_with(" (1).dmg")`.
- [x] **2.T9** Regression — existing deb tests in `update_install_flow.rs` (those passing `deb: Some(…)`) pass with the new `pkgs` arg and now assert the saved path is under the fixture `Downloads` dir (never `$HOME`), and that `out.result.manual` still contains the `sudo apt install <path>` command step + `DEB_RELAUNCH_TEXT` (old-client back-compat).
- [x] **2.T10** Commands:
  - `cd rust && nice -n 10 cargo test -j 4 -p vst-daemon --lib -- update::install update::exec`
  - `cd rust && nice -n 10 cargo test -j 4 -p vst-daemon --test update_install_flow`
  - `cd rust && nice -n 10 cargo clippy -j 4 -p vst-daemon --all-targets --all-features -- -D clippy::correctness -D clippy::suspicious -D clippy::complexity -D clippy::perf && cargo fmt --all --check`
- [x] **2.C** Commit: `feat(update): save dmg/deb into Downloads with versioned, non-clobbering names`

---

### Phase 3 — Service persistence, open route, phone scope

- [x] **3.1** `service/ops.rs` `finish_install` (`:226`): change `async fn finish_install` to `pub(super) async fn finish_install` (so `service/tests.rs` can drive it); in the Ok branch (`:228-237`) set `s.last_download = Some(d.clone())` when `outcome.result.downloaded` is `Some(d)`, before `self.persist(&s)`.
- [x] **3.2** `service/mod.rs` `build_snapshot` (fn at `:325`, `UpdateStatus` literal at `:354`): `downloaded:` per Decision 6; add `pub(crate) fn download_is_current(..)` (Decision 6 snippet) and a private `fn is_regular_file(p: &Path) -> bool` in the same file.
- [x] **3.3** New `rust/vst-daemon/src/update/opener.rs` (declare `pub(crate) mod opener;` in `update/mod.rs` next to `exec` at `:12`):
  - `pub(crate) enum OpenError { NoDownload, Missing(String), Changed, CannotOpen(String) }` + `impl OpenError { pub fn code(&self) -> UpdateApiErrorCode; pub fn status(&self) -> StatusCode }` (404 / 409 / 409 / 422) and `message() -> Option<String>`
  - `pub(crate) fn verify(rec: Option<&DownloadedFile>, current: &str, latest_seen: Option<&LatestSeen>, allowed_dirs: &[PathBuf]) -> Result<PathBuf, OpenError>` (Decision 7 checks 1-5; check 1 calls `super::service::download_is_current`)
  - `pub(crate) enum HostOs { Macos, Linux, Other }` + `pub(crate) fn host_os() -> HostOs` (from `cfg!`)
  - `pub(crate) fn open_argv(action: OpenDownloadedAction, path: &Path, os: HostOs) -> Result<(PathBuf, Vec<OsString>), OpenError>` (table in Decision 7; Linux prog = `PathBuf::from("xdg-open")`)
  - `pub(crate) fn linux_has_display(var: &dyn Fn(&str) -> Option<String>) -> bool`
- [x] **3.4** `service/ops.rs`: add
  - `pub async fn open_downloaded(self: &Arc<Self>, action: OpenDownloadedAction) -> Result<(), opener::OpenError>` — clone `state.last_download` and `state.latest_seen`; `allowed_dirs = [self.env.home().join("Downloads"), self.store.dir().join("downloads")]`; Linux display gate via `self.env.var`; run verify + `exec::run_status(.., Duration::from_secs(10))` inside `tokio::task::spawn_blocking`; map `Err(msg)` → `OpenError::CannotOpen(msg)`; log `tracing::info!(action = ?action, kind = ?rec.kind, "opened downloaded update")` (never log contents).
  - `pub fn package_download_only(&self) -> bool` (Decision 8).
  - `#[derive(Clone, Copy, Debug, PartialEq, Eq)] pub enum InstallScope { Full, PackagesOnly }`, and in `service/mod.rs` next to `mod ops;` (`:587`, which is private) add `pub use ops::InstallScope;`; `pub fn start_install_with(self: &Arc<Self>, by: StartedBy, scope: InstallScope)`; existing `start_install(by)` becomes `self.start_install_with(by, InstallScope::Full)`; thread `scope` into `drive_install` and apply the `retain` after `install_ctx()` (`:190-191`).
- [x] **3.5** `routes.rs`:
  - `fn is_mobile(p: Option<&TokenPayload>) -> bool`
  - `use crate::update::service::InstallScope;` (the re-export from 3.4)
  - `fn require_install_scope(p, svc) -> Result<InstallScope, ApiError>`: non-Mobile → `Full`; Mobile + `package_download_only()` → `PackagesOnly`; else 403 `MobileReadOnly`
  - `handle_check` (`:43-54`): `can_download: can_install || (is_mobile(..) && state.update.package_download_only())`
  - `handle_install` (`:67-105`): use `require_install_scope`, call `start_install_with(by, scope)`; rest unchanged
  - new `handle_open_downloaded(State, payload, Json(OpenDownloadedBody))`: `require_mutating_scope` first; `Ok` → `(StatusCode::OK, Json(json!({"ok": true})))`; `Err(e)` → `(e.status(), Json(UpdateApiError { message: e.message(), ..UpdateApiError::new(e.code()) }))`
  - `router()` (`:191-200`): `.route("/update/downloaded/open", post(handle_open_downloaded))`

**Verify phase 3:**
- [x] **3.T1** Unit — `opener.rs` tests (tempdir as the allowed dir; write a file named `vibe-station-1.2.3-aarch64-apple-darwin.dmg`, record its real sha256): `latest_seen.version = "1.2.3"`: `verify` → `Ok(path)`; record `None` → `NoDownload`; `current = "1.2.3"` → `NoDownload`; `latest_seen.version = "1.2.4"` → `NoDownload`; `latest_seen = None` → `NoDownload`; file deleted → `Missing`; path is a symlink to a valid file → `Missing`; file in a dir not in `allowed_dirs` → `Missing`; name `other.dmg` → `Missing`; kind `Deb` with `.dmg` name → `Missing`; one byte appended → `Changed`.
- [x] **3.T2** Unit — `opener.rs`: `open_argv(Install, p, Macos) == ("/usr/bin/open", [p])`; `(Reveal, p, Macos) == ("/usr/bin/open", ["-R", p])`; `(Install, p, Linux) == ("xdg-open", [p])`; `(Reveal, p, Linux) == ("xdg-open", [p.parent()])`; `Other` → `CannotOpen`. `linux_has_display` false for both unset/empty, true for `DISPLAY=":0"` or `WAYLAND_DISPLAY="wayland-0"`.
- [x] **3.T3** Unit — `opener.rs`: `OpenError::code()/status()` map to `no_download`/404, `download_missing`/409, `download_changed`/409, `cannot_open_on_host`/422.
- [x] **3.T4** Unit — `service/tests.rs`: set the service state's `latest_seen.version = "1.2.3"` (current older), call `svc.finish_install(Ok(InstallOutcome { result: InstallResult { version: "1.2.3".into(), updated: vec![], manual: vec![], deb_path: None, downloaded: Some(d.clone()) }, pending_restart: None })).await` directly (now `pub(super)`) with `d.version = "1.2.3"`, `d.path` = an existing tempfile. Assert:
  - persisted `update-state.json` contains `lastDownload`; `snapshot().downloaded == Some(d)`
  - deleting the file → `snapshot().downloaded == None`
  - a record with `version == current` → `None`
  - record `1.2.3` with `latest_seen.version = "1.2.4"` → `None` (a newer release makes it stale)
- [x] **3.T5** Unit — `service/tests.rs`: `package_download_only()` true for `[Dmg auto:false]`, false for `[]`, false for `[Dmg auto:false, Curl auto:true]`, true for `[Deb auto:false]`.
- [x] **3.T6** Integration — `rust/vst-daemon/tests/update_routes.rs`:
  - `mutating_routes_are_403_for_mobile` (`:177-196`) still passes and its list gains `("/api/update/downloaded/open", r#"{"action":"install"}"#)`.
  - new `mobile_can_start_package_only_install`: `svc.set_detected_for_tests(InstallMethod::Dmg, vec![dmg_target(auto:false)])`; Mobile `POST /api/update/install` → status is NOT 403 (expect 422 `no_asset` since nothing is available); Mobile `GET /api/update/check` → `canDownload == true`, `canInstall == false`.
  - new `mobile_install_403_when_auto_target_present`: targets `[Dmg auto:false, Curl auto:true]` → Mobile install 403 `mobile_read_only`; check → `canDownload == false`.
  - new `open_downloaded_without_record_is_404`: Browser token `POST /api/update/downloaded/open {"action":"reveal"}` → 404 body `{"error":"no_download"}`.
  - new `open_downloaded_rejects_bad_action`: body `{"action":"rm"}` → 4xx (axum JSON rejection).
- [x] **3.T7** Commands:
  - `cd rust && nice -n 10 cargo test -j 4 -p vst-daemon --lib -- update::`
  - `cd rust && nice -n 10 cargo test -j 4 -p vst-daemon --test update_routes --test update_install_flow`
  - `cd rust && nice -n 10 cargo clippy -j 4 -p vst-daemon --all-targets --all-features -- -D clippy::correctness -D clippy::suspicious -D clippy::complexity -D clippy::perf && cargo fmt --all --check`
- [x] **3.C** Commit: `feat(update): persist the downloaded package and add the open/reveal route`

---

### Phase 4 — CLI coherence (`vst update install`)

- [x] **4.1** `rust/vst-cli/src/commands/update_install.rs` `gate` (`:257-267`): replace `has_deb` with `has_package = targets.any(method is Dmg or Deb)`; consent required when `has_auto || has_package`; update the comment ("a dmg or .deb is downloaded into ~/Downloads, so it is gated like an auto install").
- [x] **4.2** Same file `print_done` (`:178-221`): delete the `dmg_step` / `open_browser_url` block and `fn open_browser_url` (`:170-176`); print `Downloaded and verified {path}` once (`r.downloaded.path`, else `r.deb_path`); then per kind (Decision 11) using a local `fn shell_quote(p: &str) -> String` (`'` + replace `'` with `'\''` + `'`); keep the loop printing remaining `manual` steps (curl sudo commands, text), print the deb block when `r.downloaded.kind == Deb` OR (`r.downloaded` is `None` and `r.deb_path` is `Some` — an older-shaped result); skip any step for which `is_package_step(step, r.deb_path.as_deref())` is true (Decision 1: when `deb_path` is `Some(p)`, the `Command` step with `text == format!("sudo apt install {}", p)` and the `Text` step with `text == "Then quit and relaunch vibe-station."`) so the deb command/relaunch line print once, quoted.
- [x] **4.3** Remove the now-unused `crate::platform::has_display` import only if clippy flags it unused (it is still used elsewhere — check with `grep -n has_display rust/vst-cli/src`).

**Verify phase 4:**
- [x] **4.T1** Integration — `rust/vst-cli/tests/update_command.rs` `dmg_only_prints_steps_and_url_exit_0` (`:613-690`): rename to `dmg_only_downloads_and_prints_path_exit_0`; mock result has `"manual": []` and `"downloaded": {"version":"…","kind":"dmg","path":"/tmp/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg","sha256":"<64 hex>","size":1}`; run with `&["--yes"]`; assert stdout contains `Downloaded and verified /tmp/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg`, `open '/tmp/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg'`, `drag vibe-station to Applications`; assert it does NOT contain `Checksum (optional)`.
- [x] **4.T2** Integration — new `dmg_only_non_tty_without_yes_refuses_and_does_not_install` mirroring `deb_only_non_tty_without_yes_refuses_and_does_not_install_d20` (`update_command.rs` ~`:756`): no `--yes`, non-tty → exit code `EXIT_ERROR`, stderr contains `re-run with --yes`, the `/api/update/install` mock is hit 0 times.
- [x] **4.T3** Regression — `deb_only_prints_verified_path_and_command_exit_0`: (a) as-is (mock has `deb_path` + the two deb steps, no `downloaded` = an older daemon): the path line prints exactly once (update its `sudo apt install` expectation to the quoted form); (b) add a variant whose mock also supplies `downloaded` (kind `deb`, same path); in BOTH (a) and (b) stdout contains `sudo apt install '/tmp/Downloads/vibe-station.deb'` exactly once, the unquoted `sudo apt install /tmp/Downloads/vibe-station.deb` zero times, and `Then quit and relaunch vibe-station.` exactly once (count with `stdout.matches(..).count()`).
- [x] **4.T4** Commands:
  - `cd rust && nice -n 10 cargo test -j 4 -p vst-cli --test update_command && nice -n 10 cargo test -j 4 -p vst-cli --lib commands::update_install`
  - `cd rust && nice -n 10 cargo clippy -j 4 -p vst-cli --all-targets --all-features -- -D clippy::correctness -D clippy::suspicious -D clippy::complexity -D clippy::perf && cargo fmt --all --check`
- [x] **4.C** Commit: `feat(cli): consent for dmg downloads and print the saved path`

---

### Phase 5 — Web UI

- [x] **5.1** `web-ui/src/api/update.ts`: add `export async function openDownloaded(action: OpenDownloadedAction): Promise<void>` — `POST ${baseUrl()}/update/downloaded/open`, JSON body `{ action }`, `if (!res.ok) return updateError(res);`.
- [x] **5.2** `web-ui/src/hooks/useUpdateStore.ts` (`:9-46`): state += `canDownload: boolean` (doc: "Mobile may start a package-only download"), initial `false`; `setFromCheck` destructures `canDownload` too and sets `canDownload: canDownload ?? canInstall`.
- [x] **5.3** `web-ui/src/components/update/dialogContext.ts`: `DialogCtx` += `canDownload: boolean; opening: OpenDownloadedAction | null; onOpenDownloaded: (action: OpenDownloadedAction) => void;`.
- [x] **5.4** `web-ui/src/components/update/UpdateDialog.tsx`: read `canDownload` from the store; `const [opening, setOpening] = useState<OpenDownloadedAction | null>(null)`; `handleOpenDownloaded(action)` → `setOpening(action); setActionError(null); try { await openDownloaded(action) } catch (err) { setActionError(actionErrorCopy(err)) } finally { setOpening(null) }`; pass the three new ctx fields.
- [x] **5.5** `web-ui/src/components/update/updateView.ts`:
  - export `isPackageStep(step: ManualStep, debPath?: string): boolean` — true only when `debPath` is set and (`step.kind === "command" && step.text === \`sudo apt install ${debPath}\``, or `step.kind === "text" && step.text === "Then quit and relaunch vibe-station."`) (Decision 1)
  - export `visibleManual(r: InstallResult): ManualStep[]` = `r.manual.filter((s) => !isPackageStep(s, r.debPath))`
  - replace every `lastResult.manual.length` / `r.manual.length` read with `visibleManual(..).length`: `isInstalledDone` (`:33`), `dialogState` (`:150`), `dialogTitle` (`:162`)
  - `isInstalledDone` (`:30-35`) += `&& !status.downloaded`; `dialogState` (`:146-154`): after the `lastError?.kind === "install"` line add `if (status.downloaded) return "manual";`; `dialogTitle` (`:157-166`): before the final return add `if (status.downloaded) return \`Update to ${latest}\`;`
- [x] **5.6** New `web-ui/src/components/update/DownloadedFileBlock.tsx`: props `{ downloaded: DownloadedFile; canInstall: boolean; copiedCommand: boolean; onCopyCommand: (cmd: string) => void }`; renders the path line (canInstall vs phone copy), the per-kind steps list, and for `deb` the `.update-dialog__cmd-box` with `sudo apt install <shellQuote(path)>` + `Copy command` button (reuse class names from `ManualStepsBlock.tsx:57-66`); export `shellQuote(p: string): string`. Copy strings exactly as Decision 10.
- [x] **5.7** `web-ui/src/components/update/ManualStepsBlock.tsx`: delete the `isDmg`/`isDeb`/`shaStep`/`debCmd` logic and the two package branches (`:15-41`, `:49-96`); always render the generic list (`:98-121` without the `!isDeb && !isDmg` guard), the Updated / Not updated lists, and command steps (drop the `!isDeb &&` guard at `:149`); render `visibleManual(lastResult)` instead of `lastResult.manual` both the list and the command steps (the deb command is shown, quoted, by `DownloadedFileBlock`).
- [x] **5.8** `web-ui/src/components/update/ManualUpdateView.tsx`: rewrite per Decision 10 —
  - sub-heading from `status.downloaded?.kind` (else `"Manual update required"`)
  - body: `{d && <DownloadedFileBlock …/>}` then `{status.lastResult && <ManualStepsBlock …/>}`
  - footer: Skip (unchanged, `canInstall`), Close; when `d && canInstall`: ghost `"Show in Finder"`/`"Show in folder"` (`onOpenDownloaded("reveal")`, disabled while `opening`), primary `"Install"` (`onOpenDownloaded("install")`, label `"Opening…"` while `opening === "install"`); when `d && canDownload`: ghost `"Download again"` → `onUpdateNow` (disabled while `busy`); remove the `<a … Download .dmg>` and the footer deb `Copy command` button.
- [x] **5.9** `web-ui/src/components/update/UpdateDialogViews.tsx` `availableView` (`:117-189`): notice — `canInstall` → none; `!canInstall && canDownload` → `"Downloads to the host computer's Downloads folder"`; else existing `"Update available — install from your computer"`; footer — `canInstall` unchanged; `!canInstall && canDownload` → Close + primary `"Download on host"` (`onUpdateNow`, `"Starting…"` while busy); else Close.
- [x] **5.10** `web-ui/src/components/update/errorRecovery.tsx` `actionErrorCopy` (`:94-117`): add cases — `no_download`: `"The downloaded update is gone — download it again."`; `download_missing`: `"The downloaded file was moved or deleted — download it again."`; `download_changed`: `"The downloaded file changed after it was verified — download it again."`; `cannot_open_on_host`: `"Couldn't open it on the host computer — open the file there manually."`.

**Verify phase 5:**
- [x] **5.T1** Unit — `web-ui/src/components/update/updateView.test.ts`: `dialogState({...base, downloaded: D})` is `"manual"`; with `lastError: {kind:"install",…}` and `downloaded` it is `"error"`; `isInstalledDone` is false when `downloaded` is set even with `updated: [x], manual: []`; `dialogTitle` is `"Update to v1.2.3"` with only `downloaded`; `lastResult: {version:"1.2.3", updated:[], debPath:"/d/x.deb", manual:[{kind:"command",text:"sudo apt install /d/x.deb"},{kind:"text",text:"Then quit and relaunch vibe-station."}]}` with NO `downloaded` (file deleted / superseded) → `dialogState` is `"available"` (filtered list empty); the same with an extra `{kind:"text",text:"Update foo manually."}` step → `"manual"`; `isPackageStep` is false for the command step when `debPath` is undefined.
- [x] **5.T2** UI — new `web-ui/src/components/update/ManualUpdateView.test.tsx` (render `<UpdateDialog />`, set `useUpdateStore` like `UpdateDialog.test.tsx:26-37`; `D = {version:"1.2.3",kind:"dmg",path:"/Users/u/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg",sha256:"a".repeat(64),size:1}`):
  - **downloading:** `status.install = {stage:"downloading",pct:40,startedBy:"ui"}` → text `"Downloading… 40%"`, no `Install` button.
  - **done + Install:** `downloaded: D`, `canInstall: true` → `"Saved to"` + path visible; clicking `Install` calls `openDownloaded("install")` (spy `vi.spyOn(updateApi, "openDownloaded").mockResolvedValue()`); clicking `Show in Finder` calls it with `"reveal"`; no element with role `link` named `Download .dmg`.
  - **deb:** `D` with `kind:"deb"`, path `/home/u/Downloads/vibe-station-1.2.3-x.deb` → `Show in folder` button; `Copy command` writes `sudo apt install '/home/u/Downloads/vibe-station-1.2.3-x.deb'` (spy `copyText`).
  - **phone:** `canInstall: false, canDownload: true` → text `"on the host"` visible; no `Install` / `Show in Finder` buttons; `Download again` button present.
  - **error:** `openDownloaded` rejects `new ApiError("x", 409, "download_changed")` → alert text `"The downloaded file changed after it was verified — download it again."`; rejects with code `cannot_open_on_host` → `"Couldn't open it on the host computer — open the file there manually."`.
- [x] **5.T3** UI — `web-ui/src/components/update/UpdateDialog.test.tsx`: replace `"manual-step state renders for dmg: Download .dmg, steps, .sha256, …"` (`:214-290`) with a dmg case using `downloaded: D` + `lastResult: {version:"1.2.3",updated:[],manual:[],downloaded:D}` asserting the dmg steps text, the not-updated `/Applications/vibe-station.app (dmg)` line and Skip still calling `skipUpdate("1.2.3")`; update the deb test (`~:292-339`) to supply `downloaded` (path `/home/user/Downloads/vibe-station_1.2.3_amd64.deb`) while `lastResult.manual` keeps the daemon's two deb steps, and assert `getAllByText(/sudo apt install/)` has length 1 (the quoted command from `DownloadedFileBlock`) and `"Then quit and relaunch vibe-station."` appears once; update `"lists updated vs not-updated copies in coexistence state"` (`~:341-373`) to drop the `open_url` step and add `downloaded: D`.
- [x] **5.T4** UI — `UpdateDialog.test.tsx`: phone available view — `canInstall:false, canDownload:true`, dmg-only targets → button `"Download on host"` calls `installUpdate`; `canDownload:false` → notice `"Update available — install from your computer"` and no download button.
- [x] **5.T5** Unit — `web-ui/src/hooks/useUpdateSync.test.ts` or a new `useUpdateStore.test.ts`: `setFromCheck({...status, canInstall:false, canDownload:true})` → store `canDownload === true` and `status` has no `canDownload` key; missing `canDownload` falls back to `canInstall`.
- [x] **5.T6** Regression — `web-ui/src/components/update/errorRecovery.test.tsx` and `UpdateLayer.test.tsx` / `UpdateChip.test.tsx` pass unchanged.
- [x] **5.T7** Commands:
  - `cd web-ui && npx vitest run src/components/update src/hooks/useUpdateSync.test.ts src/components/settings/UpdateSetting.test.tsx`
  - `pnpm typecheck && pnpm lint` (repo root)
- [x] **5.C** Commit: `feat(web-ui): Install / Show in Finder for daemon-downloaded updates`

---

### Phase 6 — CI artifact names + docs

- [x] **6.1** `.github/workflows/desktop-build.yml`: after `Checkout` add step `Resolve artifact version` (`id: ver`) running:
  ```bash
  set -euo pipefail
  v="$(node -p "require('./desktop/package.json').version")"
  printf 'version=%s\nsha=%s\n' "$v" "${GITHUB_SHA::7}" >> "$GITHUB_OUTPUT"
  ```
  Place it AFTER `Setup Node.js` (so `node` exists). Change the three `name:` values (`:105`, `:113`, `:121`) to `vibe-station-${{ steps.ver.outputs.version }}-${{ steps.ver.outputs.sha }}-${{ matrix.target }}.<dmg|AppImage|deb>`.
- [x] **6.2** `docs/UPDATE.md`:
  - `:20` files row: add `lastDownload` to the `update-state.json` contents.
  - `:26-27` replace the dmg/deb bullets: both are downloaded by the daemon into the host's `~/Downloads` (fallback `~/.vibe-station/downloads`) as `vibe-station-<version>-<triple>.<ext>`, suffix ` (n)` on collision, never overwriting; `.part` then signature-checked then published; dmg gets the quarantine xattr; Install opens it (`open` / `xdg-open`), Show in Finder/folder reveals it; a phone can start a package-only download but cannot Install/Reveal; the CLI asks for consent.
  - add one line under Verification: the open route re-hashes the recorded file and refuses any file it did not save.
  - add one line: release asset names are unchanged on purpose (installed updaters match them exactly); `desktop-build.yml` CI artifacts carry `<version>-<sha7>`.

**Verify phase 6:**
- [x] **6.T1** `ruby scripts/check-workflow-policy.rb .github/workflows/*.yml` prints no `VIOLATION` and exits 0; `bash scripts/test-release-policy.sh` exits 0 (it mutation-tests `desktop-build.yml`, matching `timeout-minutes: 90` and `permissions:` near its lines 178-179 — keep those lines byte-identical).
- [x] **6.T2** `bash scripts/check-release-names-in-sync.sh` exits 0 (release names untouched).
- [x] **6.T3** `python3 -c "import yaml,sys; yaml.safe_load(open('.github/workflows/desktop-build.yml'))"` exits 0 (or `ruby -ryaml -e 'YAML.load_file(".github/workflows/desktop-build.yml")'`).
- [x] **6.C** Commit: `chore(ci,docs): versioned desktop-build artifacts; document in-app downloads`

---

### Phase 7 — Full gate (what CI runs) + manual check

- [x] **7.1** Rust gate exactly as `rust-ci.yml:116` / `scripts/ci-steps.sh:34`: `mkdir -p web-ui/dist && [ -e web-ui/dist/index.html ] || touch web-ui/dist/index.html; CARGO_BUILD_JOBS=4 nice -n 10 rust/scripts/rust-gate.sh --workspace`.
- [x] **7.2** Repo checks: `bash scripts/check-version-sync.sh && bash scripts/check-rs-loc.sh && bash scripts/check-release-names-in-sync.sh && bash scripts/check-pinned-keys-in-sync.sh && bash scripts/test-release-policy.sh && ruby scripts/check-workflow-policy.rb .github/workflows/*.yml`.
- [x] **7.3** Feature-gated daemon tests CI runs (`rust-ci.yml:125-134`, `scripts/ci-steps.sh:43-52`), from the repo root, output in a fresh temp dir:
  ```bash
  OUT="$(mktemp -d "${TMPDIR:-/tmp}/vst-gate.XXXXXX")"
  nice -n 10 cargo test -j 4 --manifest-path rust/Cargo.toml -p vst-daemon --test main_logic \
    -- --exact default_build_ignores_vst_no_auth 2>&1 | tee "$OUT/no-auth-default.txt"
  grep -q "test result: ok. 1 passed" "$OUT/no-auth-default.txt"
  nice -n 10 cargo test -j 4 --manifest-path rust/Cargo.toml -p vst-daemon --features insecure-no-auth --test main_logic \
    -- --exact default_build_ignores_vst_no_auth 2>&1 | tee "$OUT/no-auth-feature.txt"
  grep -q "test result: ok. 1 passed" "$OUT/no-auth-feature.txt"
  ```
- [x] **7.4** Web gate (`scripts/ci-steps.sh:63-73`): `pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && VST_CI=1 pnpm test && pnpm --filter ./web-ui exec vite build`.
- [ ] **7.5** Optional, if Docker is up: `scripts/ci-local.sh --only rust` (runs the container gate; never export `VST_NATIVE_DAEMON_TESTS` on the host).
- [ ] **7.6** Manual (macOS, needs a real release newer than the running build — skip and note in the PR if none): in the dev sandbox or a throwaway daemon started per AGENTS.md "Killing processes you started" (isolated `HOME`, own port, kill by captured PID only), click Update now → file appears as `~/Downloads/vibe-station-<ver>-aarch64-apple-darwin.dmg`; `xattr -p com.apple.quarantine <file>` prints `0081;…;vibe-station;`; Install mounts the dmg; Show in Finder selects the file.

**Verify phase 7:**
- [x] **7.T1** Every command in 7.1–7.4 exits 0.
- [ ] **7.T2** `git status --short` shows no stray files (no `.part`, no files written outside the repo by tests — check `ls ~/Downloads | grep -c 'vibe-station-9.9.9\|test-pkg'` prints `0`).

---

## Files & Phase Impact

| File | Status | Phase | Description / Contract Change |
|------|--------|-------|-------------------------------|
| `rust/vst-types/src/rest/update.rs` | **Modified** | 1.1-1.5 | Contract: `DownloadKind`, `DownloadedFile`, `OpenDownloadedAction`, `OpenDownloadedBody`; `InstallResult.downloaded`, `UpdateStatus.downloaded`, `UpdateCheckResponse.can_download`; 4 new `UpdateApiErrorCode` variants |
| `rust/vst-types/tests/update_download_wire.rs` | **New** | 1.T1 | Wire round-trip + old-JSON compatibility |
| `rust/vst-daemon/src/update/state.rs` | **Modified** | 1.7 | Contract: `StateFile.last_download: Option<DownloadedFile>` (lenient) |
| `web-ui/src/api/types.ts` | **Modified** | 1.8 | Mirror of every wire change above |
| `rust/vst-daemon/src/update/exec.rs` | **Modified** | 2.1 | Contract: `run_status(prog, args, timeout) -> Result<(), String>` |
| `rust/vst-daemon/src/update/install/mod.rs` | **Modified** | 2.2, 2.5, 2.6 | Contract: `InstallCtx.downloads_dir`; package block calls `save::save_package`; dmg emits one `compat` text step (`save::dmg_steps`, Decision (6)); deb still emits `save::deb_steps` (back-compat, `compat`-flagged) |
| `rust/vst-daemon/src/update/install/save.rs` | **New** | 2.3 | Contract: `save_package(..) -> Result<DownloadedFile, UpdateError>`, `downloads_dir`, `versioned_name`, `candidate_name`, `publish_no_clobber` (hard link, placeholder fallback), `sweep_stale_parts`, `deb_steps`, `DEB_RELAUNCH_TEXT` · Owns: nothing (pure fs ops) |
| `rust/vst-daemon/src/update/install/manual.rs` | **Deleted** | 2.4 | Replaced by `save.rs` |
| `rust/vst-daemon/src/update/install/preflight.rs` | **Modified** | 2.7 | Test `InstallCtx` literal gains `downloads_dir` |
| `rust/vst-daemon/tests/update_install_flow.rs` | **Modified** | 2.7, 2.T8, 2.T9 | Fixture `pkgs` arg + `Downloads` tempdir; dmg test asserts saved file |
| `rust/vst-daemon/src/update/opener.rs` | **New** | 3.3 | Contract: `verify(..) -> Result<PathBuf, OpenError>`, `open_argv(..)`, `linux_has_display(..)`, `OpenError::{code,status,message}` · Owns: nothing |
| `rust/vst-daemon/src/update/mod.rs` | **Modified** | 3.3 | `pub(crate) mod opener;` |
| `rust/vst-daemon/src/update/service/mod.rs` | **Modified** | 3.2, 3.4 | Snapshot `downloaded` = filtered `last_download` (`download_is_current`: newer than current AND equal to `latest_seen`); `pub use ops::InstallScope;` |
| `rust/vst-daemon/src/update/service/ops.rs` | **Modified** | 2.7, 3.1, 3.4 | Contract: `open_downloaded(action)`, `package_download_only()`, `InstallScope`, `start_install_with(by, scope)`; persists `last_download` · Owns: `update-state.json` (existing single writer) |
| `rust/vst-daemon/src/update/service/tests.rs` | **Modified** | 3.T4, 3.T5 | Persistence/snapshot filter + package-only predicate tests |
| `rust/vst-daemon/src/update/routes.rs` | **Modified** | 3.5 | Contract: `POST /update/downloaded/open`; Mobile package-only install; `canDownload` |
| `rust/vst-daemon/tests/update_routes.rs` | **Modified** | 3.T6 | Phone scope + open route tests |
| `rust/vst-cli/src/commands/update_install.rs` | **Modified** | 4.1, 4.2 | dmg consent; prints saved path + quoted `open`/`sudo apt install`; browser-open removed |
| `rust/vst-cli/tests/update_command.rs` | **Modified** | 4.T1-4.T3 | dmg download output + non-tty refusal |
| `web-ui/src/api/update.ts` | **Modified** | 5.1 | Contract: `openDownloaded(action): Promise<void>` |
| `web-ui/src/hooks/useUpdateStore.ts` | **Modified** | 5.2 | Contract: store `canDownload: boolean` |
| `web-ui/src/components/update/dialogContext.ts` | **Modified** | 5.3 | `DialogCtx` += `canDownload`, `opening`, `onOpenDownloaded` |
| `web-ui/src/components/update/UpdateDialog.tsx` | **Modified** | 5.4 | Open handler + ctx wiring |
| `web-ui/src/components/update/updateView.ts` | **Modified** | 5.5 | `downloaded` → `"manual"`; done/title adjustments |
| `web-ui/src/components/update/DownloadedFileBlock.tsx` | **New** | 5.6 | Contract: `<DownloadedFileBlock downloaded canInstall copiedCommand onCopyCommand/>`, `shellQuote()` |
| `web-ui/src/components/update/ManualStepsBlock.tsx` | **Modified** | 5.7 | dmg/deb branches removed |
| `web-ui/src/components/update/ManualUpdateView.tsx` | **Modified** | 5.8 | Install / Show / Download again buttons; browser link removed |
| `web-ui/src/components/update/UpdateDialogViews.tsx` | **Modified** | 5.9 | Phone `"Download on host"` |
| `web-ui/src/components/update/errorRecovery.tsx` | **Modified** | 5.10 | Copy for 4 new codes |
| `web-ui/src/components/update/updateView.test.ts` | **Modified** | 5.T1 | dialogState/title/done cases |
| `web-ui/src/components/update/ManualUpdateView.test.tsx` | **New** | 5.T2 | downloading / done / deb / phone / error states |
| `web-ui/src/components/update/UpdateDialog.test.tsx` | **Modified** | 5.T3, 5.T4 | dmg browser-link assertions replaced; phone available view |
| `web-ui/src/hooks/useUpdateStore.test.ts` | **New** | 5.T5 | `canDownload` extraction + fallback |
| `.github/workflows/desktop-build.yml` | **Modified** | 6.1 | Artifact names `vibe-station-<ver>-<sha7>-<target>.<ext>` |
| `docs/UPDATE.md` | **Modified** | 6.2 | New dmg/deb flow, `lastDownload`, naming note |
