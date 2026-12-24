//! `routes/worktrees.ts` — worktrees CRUD, tree, files, diff, pr, disk-usage.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::domain::Channel;

use super::shared::Worktree;

/// `POST /worktrees` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeBody {
    pub project_id: String,
    pub mode_id: Option<String>,
    #[serde(default)]
    pub cli: Option<crate::CliId>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub dir: Option<String>,
    /// Optional/blank → derived from `prompt` or auto-generated `wip/<wtId>`.
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub prompt: Option<String>,
    pub use_tmux: Option<bool>,
    pub channel: Option<Channel>,
    pub name: Option<String>,
    pub source_agent_id: Option<String>,
    pub skip_auto_turn: Option<bool>,
    /// The account the new worktree's main session runs under (id, label or
    /// `"system"`); the server resolves it. Absent = the CLI's default account.
    #[serde(default)]
    pub account_id: Option<String>,
    /// Optional permission choice for the new worktree's main session.
    #[serde(default)]
    pub permission_choice: Option<crate::PermissionChoice>,
    /// Optional space to auto-join when the worktree's main session is created.
    #[serde(default)]
    pub space_id: Option<String>,
}

/// `PATCH /worktrees/:id/pin` and `PATCH /worktrees/:id/hide` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchWorktreeToggleBody {
    pub pinned: Option<bool>,
    pub hidden: Option<bool>,
}

/// `PATCH /worktrees/:id/pin|hide` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchWorktreeResult {
    pub ok: bool,
    pub worktree: Worktree,
}

/// `PATCH /worktrees/:id/rename` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameWorktreeBody {
    pub name: String,
}

/// `PATCH /worktrees/:id/rename` success (empty name → null).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameWorktreeResult {
    pub ok: bool,
    pub name: Option<String>,
}

/// `PATCH /worktrees/:id/reorder` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderWorktreeBody {
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
}

/// `PATCH /worktrees/:id/reorder` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderWorktreeResult {
    pub ok: bool,
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
}

/// `PUT /projects/:id/worktree-order` request body: the full desired order.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeOrderBody {
    pub ids: Vec<String>,
}

/// `PUT /projects/:id/worktree-order` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeOrderResult {
    pub ok: bool,
}

/// `POST /worktrees/:id/done` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDoneResult {
    pub ok: bool,
    pub updated: i64,
    pub terminals_released: i64,
}

/// `DELETE /worktrees/:id` 409 guard body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeNotDoneError {
    pub error: String,
    pub sessions: Vec<String>,
}

/// `GET /worktrees/disk-usage` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskUsage {
    pub device: DiskDevice,
    pub worktrees: Vec<WorktreeUsage>,
}

/// `DiskUsage.device`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskDevice {
    pub used_bytes: i64,
    pub total_bytes: i64,
    pub available_bytes: i64,
    pub mount_point: String,
}

/// One `DiskUsage.worktrees` entry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeUsage {
    pub id: String,
    pub disk_bytes: i64,
}

/// `GET /worktrees/:id/changed-paths` entry — a name-status row plus an
/// optional per-path line-level diffstat.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedPath {
    pub path: String,
    /// git porcelain status char(s).
    pub status: String,
    /// Present only when numstat matched.
    pub insertions: Option<i64>,
    /// Present only when numstat matched.
    pub deletions: Option<i64>,
    /// File mtime (ms since epoch). Set only for `scope=local` entries whose
    /// file still exists on disk (not deleted) — lets clients sort by most
    /// recently touched.
    pub mtime_ms: Option<i64>,
}

/// `GET /worktrees/:id/diffstat` — the `getDiffStat` result.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffStat {
    pub insertions: i64,
    pub deletions: i64,
}

/// State of one daemon-computed worktree diffstat (`vst-diffstat`).
///
/// - `ok` — counts are current.
/// - `unknown` — the compute failed transiently (git timeout / exec error) and
///   no value has ever been computed for this worktree.
/// - `unavailable` — no usable base (neither `origin/<base>` nor `<base>` nor
///   the worktree's recorded `base_sha` resolves).
/// - `broken` — the worktree's `.git` file points at a missing gitdir (stale
///   after a container restart / path change); `hint` carries
///   `git worktree repair`. Never retried on a timer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffStatState {
    Ok,
    Unknown,
    Unavailable,
    Broken,
}

/// One worktree's cached diffstat (`worktree:diffstat` payload /
/// `GET /worktrees/diffstats` value).
///
/// `rev` is monotonic per worktree (`max(prev + 1, unix_ms_now)`) so a client
/// drops any snapshot carrying a `rev` it already has or a lower one.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffStatEntry {
    pub insertions: u64,
    pub deletions: u64,
    pub state: DiffStatState,
    pub rev: u64,
    /// Repair / explanation hint (`broken` only today).
    pub hint: Option<String>,
}

/// `GET /api/worktrees/diffstats` response — the whole in-memory cache.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffStatsSnapshot {
    /// Keyed by worktree id.
    pub stats: std::collections::HashMap<String, DiffStatEntry>,
}

/// `GET /worktrees/:id/commits` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitsResult {
    pub commits: Vec<CommitLogEntry>,
    /// Submodule scope only: the base's pin for this submodule is not in the
    /// submodule's object store, so the list is the full log (nothing is
    /// marked off-branch). Omitted when false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub base_pin_missing: bool,
}

/// Kind of a stat target (`GET .../stat/*path`, `GET .../artifacts/:id/stat`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileStatKind {
    File,
    Dir,
    Other,
}

/// `GET .../stat/*path` and `GET .../artifacts/:artifactId/stat` response.
/// Nullable fields serialize as `null` (never omitted): the web client relies on it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    /// Echo of the requested path (artifact route: the row's canonical absolute path).
    pub path: String,
    /// Canonical absolute path; `None` when it could not be resolved.
    pub absolute_path: Option<String>,
    pub kind: FileStatKind,
    /// Bytes; `None` for dir/other.
    pub size: Option<u64>,
    /// Unix ms mtime.
    pub modified_ms: Option<i64>,
    /// Lines of an in-root regular text file <= 2 MiB; `None` otherwise (always `None` for artifacts).
    pub line_count: Option<u64>,
    /// `true` for the in-root route, `false` for the artifact route.
    pub in_root: bool,
}

/// `GET /worktrees/:id/commits` entry (`CommitLogEntry` in git.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitLogEntry {
    pub sha: String,
    pub short_sha: String,
    pub author_name: String,
    pub author_email: String,
    /// ISO 8601, author date.
    pub date: String,
    pub subject: String,
    /// Full raw commit message (subject + body).
    pub body: String,
    pub insertions: i64,
    pub deletions: i64,
    pub has_binary_changes: bool,
    pub is_on_branch: bool,
}

/// `GET /worktrees/:id/submodules` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmodulesResult {
    pub submodules: Vec<SubmoduleInfo>,
}

/// One submodule (`SubmoduleInfo` in git.ts).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleInfo {
    pub path: String,
    pub sha: Option<String>,
    pub short_sha: Option<String>,
    pub branch: Option<String>,
    pub subject: Option<String>,
    /// Legacy: compares the checkout with the parent's recorded pin. Kept for
    /// compatibility; the UI no longer reads it (see `base`).
    pub status: SubmoduleStatus,
    /// The branch checked out in the submodule (`None` = detached or
    /// uninitialized). Not the `.gitmodules` `branch` (that is `branch`).
    pub head_branch: Option<String>,
    /// The checkout sha equals the parent's index gitlink. `true` when
    /// uninitialized (nothing to compare).
    #[serde(default)]
    pub recorded: bool,
    /// The parent's index gitlink sha (what the parent records).
    pub recorded_sha: Option<String>,
    /// Lines of `git status --porcelain` in the submodule (0 when uninitialized).
    #[serde(default)]
    pub dirty: u32,
    /// The checkout compared with the base branch's pin. `None` = no range
    /// status (project scope, base unresolvable, uninitialized, conflict, or
    /// the probe failed; see `probe_failed`).
    pub base: Option<SubmoduleBase>,
    /// The probe timed out or errored and no earlier value existed.
    #[serde(default)]
    pub probe_failed: bool,
}

/// A submodule checkout compared with the pin of the worktree's base branch.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleBase {
    pub kind: SubmoduleBaseKind,
    /// Commits in `pin..checkout` (kinds `ahead` / `differs`).
    pub ahead: Option<u32>,
    /// Commits in `checkout..pin` (kind `differs`).
    pub behind: Option<u32>,
    /// The base's pin, full sha (absent for `new`).
    pub pin: Option<String>,
}

/// `SubmoduleBase.kind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubmoduleBaseKind {
    /// Checkout == the base's pin.
    Same,
    /// The base's pin is an ancestor of the checkout.
    Ahead,
    /// Neither contains the other (or the checkout is behind the pin).
    Differs,
    /// The base has no gitlink at this path (submodule added on the branch).
    New,
    /// The base's pin is not in the submodule's object store.
    Missing,
}

/// `SubmoduleInfo.status`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SubmoduleStatus {
    Clean,
    Modified,
    #[serde(rename = "out-of-date")]
    OutOfDate,
    Uninitialized,
}

/// `GET /worktrees/:id/pr` result — a discriminated union on `kind`
/// (`PrLookupResult` in github.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum PrLookupResult {
    #[serde(rename = "pr", rename_all = "camelCase")]
    Pr { pr: PrInfo },
    #[serde(rename = "no_pr")]
    NoPr,
    /// The remote is not on any supported forge. The `not_github` wire value
    /// is kept for compatibility.
    #[serde(rename = "not_github")]
    UnsupportedRemote,
    #[serde(rename = "no_credentials")]
    NoCredentials,
    #[serde(rename = "error", rename_all = "camelCase")]
    Error {
        reason: PrErrorReason,
        message: String,
        retry_after_ms: Option<i64>,
    },
}

/// `PrInfo` (github.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrInfo {
    pub number: i64,
    pub url: String,
    pub title: String,
    pub state: PrInfoState,
    pub merged: bool,
    pub draft: bool,
    pub author: Option<String>,
    /// Forge that served this lookup. Absent when an older daemon answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<crate::ForgeProvider>,
}

/// `PrInfo.state`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrInfoState {
    Open,
    Closed,
}

/// `PrLookupResult.Error.reason`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrErrorReason {
    Network,
    RateLimited,
    Auth,
    Api,
}

/// `POST /worktrees/:id/open-file` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFileBody {
    pub path: String,
}

/// `GET/POST/DELETE /worktrees/:id/open-files` response — the full updated
/// list of open file paths, relative to the worktree root.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFilesResult {
    pub paths: Vec<String>,
}

/// `POST/DELETE /worktrees/:id/open-files` request body.
///
/// `replaces` is POST-only (swap that path for `path` in place); `all` is
/// DELETE-only (clear the whole set, `path` may be empty).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFilesBody {
    #[serde(default)]
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub all: bool,
    /// The UI client making the change, echoed on `openFiles:changed`. The CLI sends none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
}

/// `POST /worktrees/:id/resolve-link` and `POST /projects/:id/resolve-link` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveLinkBody {
    pub path: String,
    #[serde(default)]
    pub cwd: Option<String>,
}

/// Target kind for a resolved link.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    File,
    Dir,
}

/// `POST /worktrees/:id/resolve-link` and `POST /projects/:id/resolve-link` response —
/// a discriminated union on `status`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status")]
pub enum ResolveLinkResult {
    #[serde(rename = "ok", rename_all = "camelCase")]
    Found {
        rel: String,
        kind: LinkKind,
        size: u64,
        binary: bool,
    },
    /// Outside the root but a live artifact of the chat's scope: `path` is the
    /// canonical absolute path (the tab key for the existing artifact reader).
    #[serde(rename = "artifact")]
    Artifact { path: String, size: u64 },
    #[serde(rename = "not_found")]
    NotFound,
    #[serde(rename = "outside")]
    Outside,
}

/// `POST /worktrees/:id/resolve-refs` and `POST /projects/:id/resolve-refs`
/// request body: candidate commit shas (0..=20, each `^[0-9a-f]{7,40}$`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveRefsBody {
    #[serde(default)]
    pub shas: Vec<String>,
}

/// The repo's known forge, for building issue/PR page links.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeRef {
    pub provider: crate::domain::ForgeProvider,
    /// `https://host/owner/name`, always https, never carries credentials.
    pub web_url: String,
}

/// `resolve-refs` response: confirmed commits (input sha -> full sha; absent
/// = not a commit here) and the repo's forge when it has a known remote.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveRefsResult {
    #[serde(default)]
    pub commits: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub forge: Option<ForgeRef>,
}

/// `GET /worktrees/:id/pending-file-opens` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingFileOpens {
    pub paths: Vec<String>,
}

/// `GET /worktrees/:id/file-list` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileListResult {
    pub files: Vec<String>,
    pub truncated: bool,
    pub source: String,
}

/// One submatch hit within a search result line.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub line: u32,
    pub pre: String,
    pub mid: String,
    pub post: String,
}

/// All matches for a single file in the search results.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileMatches {
    pub path: String,
    pub matches: Vec<SearchMatch>,
}

/// `GET /worktrees/:id/search` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub files: Vec<SearchFileMatches>,
    pub truncated: bool,
    pub total_matches: usize,
}

/// `GET /worktrees/:id/file-search` response.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResult {
    pub files: Vec<String>,
    pub truncated: bool,
    /// `true` while the key's first index walk has not produced data yet (the
    /// walk continues in the background); `files` is then empty and the client
    /// should show "indexing" and retry. Always `false` once data exists.
    #[serde(default)]
    pub indexing: bool,
}

/// `GET /worktrees/:id/gutter/*path` response — line-level git diff annotations.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GutterResult {
    pub added: Vec<u32>,
    pub deleted: Vec<u32>,
    pub modified: Vec<u32>,
}

#[cfg(test)]
mod file_stat_tests {
    use super::*;

    #[test]
    fn file_stat_serializes_camel_case_with_explicit_nulls() {
        let stat = FileStat {
            path: "/r/a".into(),
            absolute_path: Some("/r/a".into()),
            kind: FileStatKind::Dir,
            size: None,
            modified_ms: Some(123),
            line_count: None,
            in_root: true,
        };
        let json = serde_json::to_value(&stat).expect("serialize");
        assert_eq!(
            json,
            serde_json::json!({
                "path": "/r/a",
                "absolutePath": "/r/a",
                "kind": "dir",
                "size": null,
                "modifiedMs": 123,
                "lineCount": null,
                "inRoot": true
            })
        );
        let back: FileStat = serde_json::from_value(json).expect("round-trip");
        assert_eq!(back, stat);
    }
}

#[cfg(test)]
mod submodule_wire_tests {
    use super::*;

    #[test]
    fn old_submodule_body_without_new_fields_deserializes() {
        let old = serde_json::json!({
            "path": "vendor/x", "sha": "a".repeat(40), "shortSha": "aaaaaaa",
            "status": "clean"
        });
        let s: SubmoduleInfo = serde_json::from_value(old).expect("old body parses");
        assert!(!s.recorded && !s.probe_failed);
        assert_eq!(s.dirty, 0);
        assert!(s.base.is_none() && s.head_branch.is_none() && s.recorded_sha.is_none());
    }

    #[test]
    fn full_submodule_round_trips_camel_case_and_lowercase_kind() {
        let s = SubmoduleInfo {
            path: "vendor/x".into(),
            sha: Some("a".repeat(40)),
            short_sha: Some("aaaaaaa".into()),
            branch: None,
            subject: None,
            status: SubmoduleStatus::OutOfDate,
            head_branch: Some("main".into()),
            recorded: false,
            recorded_sha: Some("b".repeat(40)),
            dirty: 2,
            base: Some(SubmoduleBase {
                kind: SubmoduleBaseKind::Differs,
                ahead: Some(1),
                behind: Some(3),
                pin: Some("c".repeat(40)),
            }),
            probe_failed: false,
        };
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["headBranch"], "main");
        assert_eq!(json["recordedSha"], "b".repeat(40));
        assert_eq!(json["probeFailed"], false);
        assert_eq!(json["base"]["kind"], "differs");
        assert_eq!(json["base"]["behind"], 3);
        assert!(json.get("branch").is_none());
        let back: SubmoduleInfo = serde_json::from_value(json).unwrap();
        assert_eq!(back, s);
    }

    #[test]
    fn commits_result_base_pin_missing_is_omitted_when_false() {
        let ok = CommitsResult {
            commits: vec![],
            base_pin_missing: false,
        };
        assert_eq!(
            serde_json::to_value(&ok).unwrap(),
            serde_json::json!({ "commits": [] })
        );
        let missing = CommitsResult {
            commits: vec![],
            base_pin_missing: true,
        };
        assert_eq!(
            serde_json::to_value(&missing).unwrap()["basePinMissing"],
            true
        );
        let parsed: CommitsResult = serde_json::from_str(r#"{"commits":[]}"#).unwrap();
        assert!(!parsed.base_pin_missing);
    }
}
