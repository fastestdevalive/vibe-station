//! Re-anchoring: keep every comment's anchor true to the file as it is now.
//!
//! Triggers are push-only (no polling): the bounded [`PathWatcher`] reports
//! changes of commented files and of a worktree's git state, and the artifacts
//! owner reports moves and disappearances of artifact files. Events mark a scope
//! dirty; a scope is re-checked 500 ms after its LAST event (never later than 5 s
//! after its first), one pass in flight per scope, and the results leave as the
//! owner's usual coalesced `comment-threads:changed` (one event per scope per window).
//!
//! - Content changes re-anchor the comments of the changed path; a HEAD / index
//!   change re-anchors only the diff-surface threads of that worktree.
//! - Writes a thread's `targetKey` and `anchor` only, emits changed threads only,
//!   and of a resolved thread only follows its file.
//! - A file that vanished is followed to its new name when that is certain
//!   ([`crate::comments::reanchor_follow`]), otherwise it is `file_missing`; an
//!   artifact that vanished additionally goes through
//!   `ArtifactsHandle::revalidate_paths` so the Artifacts list agrees (R114). An
//!   artifact `Moved` event rewrites the path and records `movedFrom`.
//! - A watcher or artifact-stream `Lagged` means events were lost: everything is
//!   re-checked (artifacts via `list(scope)`).
//! - A failed read or git call keeps the last known anchor.
//! - Paths whose directory lost its watch (over budget) are `cant_check`
//!   (`watch_limit`) until the slot returns.
//!
//! Bodies are never logged: only ids, counts and scope ids.

use std::collections::{HashMap, HashSet};
use std::fmt::Display;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{broadcast, Notify, Semaphore};
use tokio::time::Instant;
use vst_artifacts::{ArtifactChange, PageGrant, PageReadError, ReadOutcome, ScopeResolver};
use vst_fswatch::path_watcher::{PathWatcher, WatchEvent};
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::comment_anchor::{AnchorReason, DiffScope, DiffSide, LineSpan, PathKind};
use vst_types::{CommentSends, ServerEvent, TextSurface, TextTarget};

use crate::comments::anchor::{
    anchor_html, anchor_text, locate_html_source, old_side_lines, Corpus, Outcome, MAX_ANCHOR_BYTES,
};
use crate::comments::handle::{lock, or_warn, ReviewHandle};
use crate::comments::html_plain::{html_plain_lines, MAX_HTML_BYTES};
use crate::comments::md_plain::md_plain_lines;
use crate::comments::reanchor_follow::Prints;
use crate::comments::reanchor_threads::{follows_git, thread_path, Spot};
use crate::comments::threads::file_of;

/// A scope is re-checked this long after its last watch event.
pub const REANCHOR_DEBOUNCE: Duration = Duration::from_millis(500);
/// ... but never later than this after its first.
pub const REANCHOR_MAX_WAIT: Duration = Duration::from_secs(5);
/// Scopes re-anchored at the same time.
const CONCURRENT_PASSES: usize = 2;
/// Renames followed in one chain (`a -> b -> c`).
pub(crate) const MAX_RENAME_HOPS: usize = 8;

/// What changed in a scope since its last pass.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Dirty {
    /// Re-check every comment (boot, resync after lost events).
    pub all: bool,
    /// HEAD / index changed: re-check diff-surface comments.
    pub git: bool,
    /// Re-check every artifact comment (an artifact row was removed, resync).
    pub artifacts: bool,
    /// Absolute paths whose content (or existence) changed.
    pub paths: HashSet<PathBuf>,
    /// Artifact moves `(from, to)` to follow.
    pub moves: Vec<(PathBuf, PathBuf)>,
}

struct DirtyEntry {
    dirty: Dirty,
    first: Instant,
    due: Instant,
}

/// The watcher side of a [`ReviewHandle`].
pub(crate) struct Watching {
    watcher: PathWatcher,
    pub(crate) prints: Prints,
    resolver: Arc<dyn ScopeResolver>,
    dirty: Mutex<HashMap<ScopeKey, DirtyEntry>>,
    in_flight: Mutex<HashSet<ScopeKey>>,
    wake: Notify,
    passes: Semaphore,
}

impl Watching {
    pub(crate) fn new(watcher: PathWatcher, resolver: Arc<dyn ScopeResolver>) -> Self {
        Watching {
            watcher,
            prints: Prints::default(),
            resolver,
            dirty: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashSet::new()),
            wake: Notify::new(),
            passes: Semaphore::new(CONCURRENT_PASSES),
        }
    }
}

/// The key under which a scope's git state is watched.
fn git_key(scope: &ScopeKey) -> String {
    match scope.scope_kind {
        ScopeKind::Worktree => scope.scope_id.clone(),
        ScopeKind::Project => format!("project:{}", scope.scope_id),
        ScopeKind::Vibe => format!("vibe:{}", scope.scope_id),
    }
}

fn scope_of_git_key(key: &str) -> ScopeKey {
    match key.strip_prefix("project:") {
        Some(id) => ScopeKey::project(id),
        None => ScopeKey::worktree(key),
    }
}

/// A file as the last read left it.
#[derive(Clone)]
enum FileState {
    Text(Arc<String>),
    TooLarge,
    Missing,
    Failed,
}

/// A parent directory swapped for a symlink after the canonical check would
/// make the opened fd point outside the checkout: ask the fd where it really is.
fn fd_inside_root(file: &std::fs::File, canon_root: &Path) -> bool {
    match vst_artifacts::reader::fd_real_path(file) {
        Some(real) => real.starts_with(canon_root),
        None => true,
    }
}

fn read_text_blocking(root: &Path, path: &Path, max_bytes: u64) -> FileState {
    use std::io::Read;
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return FileState::Missing,
        Err(_) => return FileState::Failed,
    };
    if !meta.is_file() {
        return FileState::Missing;
    }
    // A symlink must not lead the read out of the checkout.
    let (canon_root, inside) = match (std::fs::canonicalize(root), std::fs::canonicalize(path)) {
        (Ok(r), Ok(p)) => {
            let inside = p.starts_with(&r);
            (r, inside)
        }
        _ => return FileState::Failed,
    };
    if !inside {
        return FileState::Failed;
    }
    if meta.len() > max_bytes {
        return FileState::TooLarge;
    }
    let Ok(file) = std::fs::File::open(path) else {
        return FileState::Failed;
    };
    if !fd_inside_root(&file, &canon_root) {
        return FileState::Failed;
    }
    let mut buf = Vec::new();
    if file
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .is_err()
    {
        return FileState::Failed;
    }
    if buf.len() as u64 > max_bytes {
        return FileState::TooLarge;
    }
    FileState::Text(Arc::new(String::from_utf8_lossy(&buf).into_owned()))
}

/// Read a validated [`vst_artifacts::PageFile`] descriptor up to `max_bytes`.
async fn read_page_file(page: vst_artifacts::PageFile, max_bytes: u64) -> FileState {
    use std::io::Read;
    tokio::task::spawn_blocking(move || -> FileState {
        if page.len > max_bytes {
            return FileState::TooLarge;
        }
        let mut buf = Vec::new();
        let mut reader = page.file.as_ref().take(max_bytes.saturating_add(1));
        if reader.read_to_end(&mut buf).is_err() {
            return FileState::Failed;
        }
        if buf.len() as u64 > max_bytes {
            return FileState::TooLarge;
        }
        FileState::Text(Arc::new(String::from_utf8_lossy(&buf).into_owned()))
    })
    .await
    .unwrap_or(FileState::Failed)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum CorpusKind {
    Plain,
    Markdown,
    Html,
}

fn build_corpus(text: &str, kind: CorpusKind) -> Corpus {
    match kind {
        CorpusKind::Plain => Corpus::from_text(text),
        CorpusKind::Markdown => {
            let lines = md_plain_lines(text);
            Corpus::from_lines(lines.iter().map(|(n, t)| (*n, t.as_str())))
        }
        CorpusKind::Html => {
            let lines = html_plain_lines(text);
            Corpus::from_lines_unspaced(lines.iter().map(|(n, t)| (*n, t.as_str())))
        }
    }
}

pub(crate) type Base = (DiffScope, Option<String>);

/// Per-pass caches: a file read once however many comments point at it.
pub(crate) struct PassCtx {
    pub(crate) root: PathBuf,
    pub(crate) scope: ScopeKey,
    /// When the thread being re-anchored was made: older history is not its own.
    pub(crate) commented_at: String,
    /// The oldest of the scope's threads: no history before it is read.
    pub(crate) oldest: String,
    removals: HashMap<String, Option<Arc<vst_git::Removals>>>,
    /// [`vst_git::head_never_had`] by `(present, absent)`.
    never_had: HashMap<(String, String), bool>,
    files: HashMap<(PathBuf, u64), FileState>,
    corpora: HashMap<(PathBuf, CorpusKind), Arc<Corpus>>,
    renames: HashMap<Base, Option<HashMap<String, String>>>,
    untracked: Option<Option<Arc<Vec<PathBuf>>>>,
    /// Where each vanished file's content was found, by old path.
    pub(crate) followed: HashMap<(PathBuf, PathKind), Option<PathBuf>>,
    diffs: HashMap<(String, Option<String>, Base), Option<Arc<Corpus>>>,
    pub(crate) worktree_base: Option<Option<String>>,
}

impl PassCtx {
    fn new(root: PathBuf, scope: ScopeKey) -> Self {
        PassCtx {
            root,
            scope,
            commented_at: String::new(),
            oldest: String::new(),
            removals: HashMap::new(),
            never_had: HashMap::new(),
            files: HashMap::new(),
            corpora: HashMap::new(),
            renames: HashMap::new(),
            untracked: None,
            followed: HashMap::new(),
            diffs: HashMap::new(),
            worktree_base: None,
        }
    }

    async fn file(&mut self, path: &Path, max_bytes: u64) -> FileState {
        let key = (path.to_path_buf(), max_bytes);
        if let Some(f) = self.files.get(&key) {
            return f.clone();
        }
        let (root, p) = (self.root.clone(), path.to_path_buf());
        let state = tokio::task::spawn_blocking(move || read_text_blocking(&root, &p, max_bytes))
            .await
            .unwrap_or(FileState::Failed);
        self.files.insert(key, state.clone());
        state
    }

    fn corpus(&mut self, path: &Path, text: &Arc<String>, kind: CorpusKind) -> Arc<Corpus> {
        Arc::clone(
            self.corpora
                .entry((path.to_path_buf(), kind))
                .or_insert_with(|| Arc::new(build_corpus(text, kind))),
        )
    }

    /// The untracked, not ignored files (absolute); `None` when git failed, so a
    /// partial list cannot make a match look unique. No checkout has none.
    pub(crate) async fn untracked(&mut self) -> Option<Arc<Vec<PathBuf>>> {
        if self.untracked.is_none() {
            let listed = match vst_git::untracked_files(&self.root).await {
                Ok(files) => Some(files.into_iter().map(|f| self.root.join(f)).collect()),
                Err(_) => (!self.root.join(".git").exists()).then(Vec::new),
            };
            self.untracked = Some(listed.map(Arc::new));
        }
        self.untracked.clone().flatten()
    }

    /// The committed removals of a repo path; `None` when git failed.
    pub(crate) async fn removals(&mut self, path: &str) -> Option<Arc<vst_git::Removals>> {
        if let Some(r) = self.removals.get(path) {
            return r.clone();
        }
        let found = vst_git::path_removals(&self.root, path, &self.oldest)
            .await
            .ok()
            .map(Arc::new);
        self.removals.insert(path.to_string(), found.clone());
        found
    }

    /// Cached [`vst_git::head_never_had`]; a git failure counts as `false`.
    pub(crate) async fn head_never_had(&mut self, present: &str, absent: &str) -> bool {
        let key = (present.to_string(), absent.to_string());
        if let Some(yes) = self.never_had.get(&key) {
            return *yes;
        }
        let yes = vst_git::head_never_had(&self.root, present, absent)
            .await
            .unwrap_or(false);
        self.never_had.insert(key, yes);
        yes
    }

    /// The rename map of a diff base; `None` when git failed (keep last known).
    pub(crate) async fn renames(&mut self, base: &Base) -> Option<HashMap<String, String>> {
        if let Some(m) = self.renames.get(base) {
            return m.clone();
        }
        let map = vst_git::rename_map(&self.root, base.0, base.1.as_deref())
            .await
            .ok();
        self.renames.insert(base.clone(), map.clone());
        map
    }
}

/// Removes a scope from `in_flight` and wakes the loop when its pass ends,
/// normally or by panic.
struct FlightGuard<'a> {
    w: &'a Watching,
    scope: &'a ScopeKey,
}

impl Drop for FlightGuard<'_> {
    fn drop(&mut self) {
        lock(&self.w.in_flight).remove(self.scope);
        self.w.wake.notify_one();
    }
}

impl ReviewHandle {
    pub(crate) fn watching(&self) -> Option<&Watching> {
        self.0.watching.as_ref()
    }

    /// The daemon's data home (needs the resolver of [`Self::with_watcher`]).
    pub(crate) fn data_home(&self) -> Option<PathBuf> {
        self.watching().map(|w| w.resolver.vst_home())
    }

    /// The checkout of a scope (needs the resolver of [`Self::with_watcher`]).
    pub(crate) async fn scope_root(&self, scope: &ScopeKey) -> Option<PathBuf> {
        self.watching()?.resolver.scope_root(scope).await
    }

    // ── Dirty bookkeeping ─────────────────────────────────────────────────────

    fn mark(&self, scope: &ScopeKey, f: impl FnOnce(&mut Dirty)) {
        let Some(w) = self.watching() else { return };
        let now = Instant::now();
        {
            let mut map = lock(&w.dirty);
            let e = map.entry(scope.clone()).or_insert_with(|| DirtyEntry {
                dirty: Dirty::default(),
                first: now,
                due: now,
            });
            f(&mut e.dirty);
            e.due = (now + REANCHOR_DEBOUNCE).min(e.first + REANCHOR_MAX_WAIT);
        }
        w.wake.notify_one();
    }

    /// Make `scope` due right now (boot, resync, a restored old card).
    pub(crate) fn mark_all_now(&self, scope: &ScopeKey) {
        self.mark(scope, |d| d.all = true);
        if let Some(w) = self.watching() {
            if let Some(e) = lock(&w.dirty).get_mut(scope) {
                e.due = Instant::now();
            }
        }
    }

    /// Scopes whose debounce elapsed and that have no pass in flight; they leave
    /// the dirty map and become in flight. `force` ignores the debounce.
    fn take_ready(&self, force: bool) -> Vec<(ScopeKey, Dirty)> {
        let Some(w) = self.watching() else {
            return Vec::new();
        };
        let now = Instant::now();
        let mut map = lock(&w.dirty);
        let mut flying = lock(&w.in_flight);
        let ready: Vec<ScopeKey> = map
            .iter()
            .filter(|(s, e)| (force || e.due <= now) && !flying.contains(*s))
            .map(|(s, _)| s.clone())
            .collect();
        ready
            .into_iter()
            .filter_map(|s| {
                let e = map.remove(&s)?;
                flying.insert(s.clone());
                Some((s, e.dirty))
            })
            .collect()
    }

    /// When the next not-in-flight scope is due.
    fn next_due(&self) -> Option<Instant> {
        let w = self.watching()?;
        let map = lock(&w.dirty);
        let flying = lock(&w.in_flight);
        map.iter()
            .filter(|(s, _)| !flying.contains(*s))
            .map(|(_, e)| e.due)
            .min()
    }

    async fn run_pass(&self, scope: ScopeKey, dirty: Dirty) -> usize {
        let Some(w) = self.watching() else { return 0 };
        // Clears the in-flight marker even if the pass panics, so the scope can
        // be re-anchored again.
        let _flight = FlightGuard { w, scope: &scope };
        let n = match w.passes.acquire().await {
            Ok(_permit) => self.reanchor_scope(&scope, &dirty).await,
            Err(_) => 0,
        };
        if w.watcher.has_failed() {
            w.watcher.retry_failed().await;
        }
        n
    }

    /// Re-check every dirty scope now, ignoring the debounce, and wait for the
    /// passes. Returns how many comments changed. (Tests, shutdown.)
    pub async fn flush_reanchor(&self) -> usize {
        let ready = self.take_ready(true);
        let mut total = 0;
        for (scope, dirty) in ready {
            total += self.run_pass(scope, dirty).await;
        }
        total
    }

    // ── Event intake ──────────────────────────────────────────────────────────

    /// Fold one watcher event into the dirty map.
    pub fn on_watch_event(&self, ev: WatchEvent) {
        match ev {
            WatchEvent::PathChanged { scope, path } => {
                self.mark(&scope, |d| {
                    d.paths.insert(path);
                });
            }
            WatchEvent::GitStateChanged { worktree_id } => {
                self.mark(&scope_of_git_key(&worktree_id), |d| d.git = true);
            }
            WatchEvent::Evicted { paths } | WatchEvent::Restored { paths } => {
                for (scope, path) in paths {
                    self.mark(&scope, |d| {
                        d.paths.insert(path);
                    });
                }
            }
        }
    }

    /// Fold one artifact change into the dirty map.
    pub fn on_artifact_change(&self, change: ArtifactChange) {
        match change {
            ArtifactChange::Written { scope, path, .. }
            | ArtifactChange::Missing { scope, path, .. } => {
                self.mark(&scope, |d| {
                    d.paths.insert(path);
                });
            }
            ArtifactChange::Moved {
                scope, from, to, ..
            } => self.mark(&scope, |d| d.moves.push((from, to))),
            ArtifactChange::Removed { scope, .. } => self.mark(&scope, |d| d.artifacts = true),
        }
    }

    /// The watcher lost events: re-check every scope that has comments.
    pub async fn on_watch_lagged(&self) {
        for scope in self.commented_scopes().await {
            self.mark_all_now(&scope);
        }
    }

    /// The artifact stream lost events: resync each scope that has artifact
    /// comments through `list(scope)` (which re-validates the rows), then
    /// re-check those comments.
    pub async fn on_artifact_lagged(&self) {
        for scope in self.commented_scopes().await {
            let artifacts = self.watched_threads(&scope).await.is_some_and(|t| {
                t.iter()
                    .any(|t| matches!(file_of(&t.target), Some((_, PathKind::Artifact))))
            });
            if artifacts {
                let _ = self.0.artifacts.list(&scope).await;
                self.mark(&scope, |d| d.artifacts = true);
            }
        }
    }

    async fn on_bus_event(&self, ev: ServerEvent) {
        match ev {
            ServerEvent::WorktreeDeleted { worktree_id } => {
                self.purge_scope(&ScopeKey::worktree(worktree_id)).await;
            }
            ServerEvent::ProjectDeleted { project_id } => {
                self.purge_scope(&ScopeKey::project(project_id)).await;
                // Its worktrees went with it.
                self.purge_missing_scopes().await;
            }
            _ => {}
        }
    }

    // ── The loop ──────────────────────────────────────────────────────────────

    /// The watch-driven loop. Returns at once when no watcher is attached.
    pub(crate) async fn run_reanchor(&self) {
        let Some(w) = self.watching() else { return };
        let mut watch_rx = w.watcher.subscribe();
        let mut art_rx = self.0.artifacts.subscribe_changes();
        let mut bus_rx = self.0.broadcaster.subscribe();
        // Boot: one lazy pass over every scope that has comments.
        for scope in self.commented_scopes().await {
            self.sync_watches(&scope).await;
            self.mark_all_now(&scope);
        }
        loop {
            let due = self.next_due();
            tokio::select! {
                ev = watch_rx.recv() => match ev {
                    Ok(e) => self.on_watch_event(e),
                    Err(broadcast::error::RecvError::Lagged(_)) => self.on_watch_lagged().await,
                    Err(broadcast::error::RecvError::Closed) => return,
                },
                ch = art_rx.recv() => match ch {
                    Ok(c) => self.on_artifact_change(c),
                    Err(broadcast::error::RecvError::Lagged(_)) => self.on_artifact_lagged().await,
                    Err(broadcast::error::RecvError::Closed) => return,
                },
                ev = bus_rx.recv() => match ev {
                    Ok(e) => self.on_bus_event(e).await,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        self.purge_missing_scopes().await;
                        self.on_watch_lagged().await;
                    }
                    Err(broadcast::error::RecvError::Closed) => return,
                },
                () = async {
                    match due {
                        Some(t) => tokio::time::sleep_until(t).await,
                        None => std::future::pending().await,
                    }
                } => {}
                () = w.wake.notified() => {}
            }
            for (scope, dirty) in self.take_ready(false) {
                let me = self.clone();
                tokio::spawn(async move {
                    me.run_pass(scope, dirty).await;
                });
            }
        }
    }

    // ── Watch registration ────────────────────────────────────────────────────

    /// Every scope that has a thread.
    async fn commented_scopes(&self) -> Vec<ScopeKey> {
        or_warn(
            self.0.store.comment_thread_scopes().await,
            "list comment thread scopes",
        )
    }

    /// Make the watcher's registrations for `scope` equal to its threads' files
    /// (and its git state, when it has diff comments). Newly watched paths are
    /// re-checked once, closing the gap before the watch existed.
    pub async fn sync_watches(&self, scope: &ScopeKey) {
        let Some(w) = self.watching() else { return };
        let root = w.resolver.scope_root(scope).await;
        let threads = match &root {
            // Keep the current registrations: an unreadable store is not "no
            // comments".
            Some(_) => match self.watched_threads(scope).await {
                Some(t) => t,
                None => return,
            },
            None => Vec::new(),
        };
        let key = git_key(scope);
        let Some(root) = root.filter(|_| !threads.is_empty()) else {
            w.watcher.unwatch_scope(scope).await;
            w.watcher.unwatch_git_state(&key).await;
            return;
        };
        let mut desired: HashMap<PathBuf, String> = HashMap::new();
        for t in &threads {
            let Some(path) = thread_path(&root, t) else {
                continue;
            };
            let stamp = desired.entry(path).or_default();
            // Resolved threads are only followed: first to lose a watch slot.
            if t.resolved_at.is_none() && t.created_at > *stamp {
                stamp.clone_from(&t.created_at);
            }
        }
        let registered = w.watcher.registered(scope);
        let mut fresh = Vec::new();
        for (path, stamp) in &desired {
            if registered.get(path) != Some(stamp) {
                w.watcher.watch(scope, path, stamp).await;
                // New, or a resolved thread's file that has an open one again.
                if matches!(registered.get(path).map(String::as_str), None | Some("")) {
                    fresh.push(path.clone());
                }
            }
        }
        for path in registered.keys().filter(|p| !desired.contains_key(*p)) {
            w.watcher.unwatch(scope, path).await;
        }
        if !fresh.is_empty() {
            self.mark(scope, |d| d.paths.extend(fresh));
        }
        if !threads.iter().any(follows_git) {
            w.watcher.unwatch_git_state(&key).await;
        } else if !w.watcher.watches_git_state(&key) {
            match vst_git::git_dir(&root).await {
                Ok(dir) => {
                    w.watcher.watch_git_state(&key, &dir).await;
                    // HEAD may have moved before the watch existed.
                    self.mark(scope, |d| d.git = true);
                }
                Err(e) => {
                    tracing::debug!(scope = %scope.scope_id, "[vst] no git dir to watch: {e}");
                }
            }
        }
    }

    /// How many paths of `scope` the watcher currently has registered.
    pub fn watch_registered(&self, scope: &ScopeKey) -> usize {
        self.watching()
            .map_or(0, |w| w.watcher.registered(scope).len())
    }

    // ── Purge ─────────────────────────────────────────────────────────────────

    /// Drop a deleted scope's comments and its watches.
    pub async fn purge_scope(&self, scope: &ScopeKey) {
        self.purge_threads(scope).await;
        if let Some(w) = self.watching() {
            w.watcher.unwatch_scope(scope).await;
            w.watcher.unwatch_git_state(&git_key(scope)).await;
            lock(&w.dirty).remove(scope);
        }
    }

    /// Purge every comment scope whose worktree / project no longer exists.
    /// For live events only (it needs the watch wiring): boot uses
    /// [`purge_orphan_scopes_after_migration`](Self::purge_orphan_scopes_after_migration).
    pub async fn purge_missing_scopes(&self) -> usize {
        let Some(w) = self.watching() else { return 0 };
        let mut purged = 0;
        for scope in self.commented_scopes().await {
            if !w.resolver.scope_exists(&scope).await {
                self.purge_scope(&scope).await;
                purged += 1;
            }
        }
        purged
    }

    /// The boot twin of [`purge_missing_scopes`](Self::purge_missing_scopes):
    /// comment threads have no foreign keys (a project save re-inserts worktrees
    /// and sessions), so those of deleted worktrees / projects are swept here.
    /// Same safety rule as the artifact purge: only when the manifest migration
    /// succeeded on THIS boot (a partial one looks like "the user deleted
    /// everything"), and never when there is no project at all. Returns the
    /// number of scopes removed, `None` when the sweep was skipped or could not
    /// list the scopes.
    pub async fn purge_orphan_scopes_after_migration<T, E: Display>(
        &self,
        migration: &Result<T, E>,
    ) -> Option<usize> {
        if let Err(e) = migration {
            tracing::warn!(
                "[vst] comment orphan purge skipped: manifest migration failed this boot: {e}"
            );
            return None;
        }
        let projects = self.0.store.get_all_projects().await;
        if projects.is_empty() {
            return None;
        }
        let scopes = match self.0.store.comment_thread_scopes().await {
            Ok(scopes) => scopes,
            Err(e) => {
                tracing::warn!("[vst] comment orphan purge failed (non-fatal): {e}");
                return None;
            }
        };
        let mut removed = 0;
        for scope in scopes {
            let known = match scope.scope_kind {
                ScopeKind::Project => projects.iter().any(|p| p.id == scope.scope_id),
                ScopeKind::Worktree => projects
                    .iter()
                    .any(|p| p.worktrees.iter().any(|w| w.id == scope.scope_id)),
                ScopeKind::Vibe => false,
            };
            if !known {
                self.scope_gone(scope).await;
                removed += 1;
            }
        }
        if removed > 0 {
            tracing::info!("[vst] purged the comments of {removed} deleted scope(s)");
        }
        Some(removed)
    }

    // ── One pass ──────────────────────────────────────────────────────────────

    /// Re-anchor the threads of `scope` that `dirty` touches. Returns how many
    /// changed (and were queued for `comment-threads:changed`).
    pub async fn reanchor_scope(&self, scope: &ScopeKey, dirty: &Dirty) -> usize {
        let Some(w) = self.watching() else { return 0 };
        let Some(root) = w.resolver.scope_root(scope).await else {
            return 0;
        };
        let mut ctx = PassCtx::new(root, scope.clone());
        self.reanchor_threads(w, &mut ctx, dirty).await
    }

    /// Where the quote of `spot` is now (its key and `moved_from` follow a
    /// move); `None` keeps the last known anchor.
    pub(crate) async fn anchor_one(
        &self,
        w: &Watching,
        ctx: &mut PassCtx,
        spot: &mut Spot<'_>,
    ) -> Option<Outcome> {
        let abs = spot.abs_path(&ctx.root);
        if w.watcher.is_evicted(&ctx.scope, &abs) {
            Some(Outcome::cant_check(AnchorReason::WatchLimit))
        } else if spot.text.path_kind == PathKind::Artifact {
            self.anchor_artifact(ctx, spot).await
        } else {
            self.anchor_repo(ctx, spot).await
        }
    }

    async fn anchor_repo(&self, ctx: &mut PassCtx, c: &mut Spot<'_>) -> Option<Outcome> {
        let html = c.text.surface == TextSurface::Html;
        let max_bytes = if html {
            MAX_HTML_BYTES
        } else {
            MAX_ANCHOR_BYTES
        };
        let mut abs = ctx.root.join(&c.key);
        let mut state = ctx.file(&abs, max_bytes).await;
        if matches!(state, FileState::Missing) {
            let moved = self
                .follow_file(
                    ctx,
                    &c.key,
                    PathKind::Repo,
                    c.moved_from.as_deref(),
                    c.base_sha(),
                )
                .await;
            match moved {
                Some(new_rel) => {
                    c.moved_from = Some(std::mem::replace(&mut c.key, new_rel));
                    abs = ctx.root.join(&c.key);
                    state = ctx.file(&abs, max_bytes).await;
                }
                None => return Some(Outcome::file_missing()),
            }
        }
        let text = match state {
            FileState::Text(t) => t,
            FileState::TooLarge => return Some(Outcome::cant_check(AnchorReason::FileTooLarge)),
            FileState::Missing => return Some(Outcome::file_missing()),
            FileState::Failed => return None,
        };
        if html {
            let corpus = ctx.corpus(&abs, &text, CorpusKind::Html);
            return Some(anchor_html(c.text, &corpus, &text));
        }
        let corpus = match (c.text.surface, c.text.diff.as_ref().map(|d| d.side)) {
            (TextSurface::Markdown, _) => ctx.corpus(&abs, &text, CorpusKind::Markdown),
            (TextSurface::Diff, Some(DiffSide::Old)) => self.old_side_corpus(ctx, c).await?,
            _ => ctx.corpus(&abs, &text, CorpusKind::Plain),
        };
        Some(anchor_text(c.text, &corpus))
    }

    /// The old side of the comment's diff as a corpus; `None` keeps the last
    /// known anchor (git failed).
    async fn old_side_corpus(&self, ctx: &mut PassCtx, c: &Spot<'_>) -> Option<Arc<Corpus>> {
        let scope = c.text.diff.as_ref().map_or(DiffScope::Local, |d| d.scope);
        let base: Base = (scope, c.base_sha());
        let old_path = ctx
            .renames(&base)
            .await?
            .into_iter()
            .find(|(_, new)| *new == c.key)
            .map(|(old, _)| old);
        let key = (c.key.clone(), old_path.clone(), base.clone());
        if let Some(cached) = ctx.diffs.get(&key) {
            return cached.clone();
        }
        let corpus = vst_git::file_diff(
            &ctx.root,
            base.0,
            base.1.as_deref(),
            &c.key,
            old_path.as_deref(),
        )
        .await
        .ok()
        .map(|diff| {
            let rows = old_side_lines(&diff);
            Arc::new(Corpus::from_lines(
                rows.iter().map(|(n, t)| (*n, t.as_str())),
            ))
        });
        ctx.diffs.insert(key, corpus.clone());
        corpus
    }

    async fn anchor_artifact(&self, ctx: &mut PassCtx, c: &mut Spot<'_>) -> Option<Outcome> {
        let mut path = PathBuf::from(&c.key);
        let mut gone = tokio::fs::symlink_metadata(&path)
            .await
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
        if gone {
            let moved = self
                .follow_file(ctx, &c.key, PathKind::Artifact, None, None)
                .await;
            if let Some(to) = moved {
                path = PathBuf::from(&to);
                c.moved_from = Some(std::mem::replace(&mut c.key, to));
                gone = false;
            }
        }
        let scope = &ctx.scope;
        if gone {
            // R114: the Artifacts list must agree before the comment says so.
            self.0
                .artifacts
                .revalidate_paths(scope, std::slice::from_ref(&path))
                .await;
            return Some(Outcome::file_missing());
        }
        let Some(id) = self.0.artifacts.authorize_read(scope, &path).await else {
            return Some(Outcome::file_missing());
        };
        if c.text.surface == TextSurface::Html {
            return match self.read_artifact_page(scope, &path, id).await {
                FileState::Text(text) => {
                    let corpus = ctx.corpus(&path, &text, CorpusKind::Html);
                    Some(anchor_html(c.text, &corpus, &text))
                }
                FileState::TooLarge => Some(Outcome::cant_check(AnchorReason::FileTooLarge)),
                FileState::Missing => {
                    self.0
                        .artifacts
                        .revalidate_paths(scope, std::slice::from_ref(&path))
                        .await;
                    Some(Outcome::file_missing())
                }
                FileState::Failed => None,
            };
        }
        match self.0.artifacts.read_content(&id).await {
            ReadOutcome::Text {
                bytes,
                total,
                truncated,
                ..
            } => {
                if truncated || total > MAX_ANCHOR_BYTES {
                    return Some(Outcome::cant_check(AnchorReason::FileTooLarge));
                }
                let text = String::from_utf8_lossy(&bytes);
                let kind = if c.text.surface == TextSurface::Markdown {
                    CorpusKind::Markdown
                } else {
                    CorpusKind::Plain
                };
                Some(anchor_text(c.text, &build_corpus(&text, kind)))
            }
            ReadOutcome::TooLarge { .. } => Some(Outcome::cant_check(AnchorReason::FileTooLarge)),
            ReadOutcome::Missing => {
                self.0
                    .artifacts
                    .revalidate_paths(scope, std::slice::from_ref(&path))
                    .await;
                Some(Outcome::file_missing())
            }
            ReadOutcome::NotFound => Some(Outcome::file_missing()),
            ReadOutcome::Binary { .. } | ReadOutcome::Image { .. } => Some(Outcome::outdated()),
            _ => None,
        }
    }
}

// ── Rendered HTML (`html` surface) ────────────────────────────────────────────

impl ReviewHandle {
    /// A whole artifact page, up to [`MAX_HTML_BYTES`] (`read_content` cuts at 1 MiB).
    async fn read_artifact_page(&self, scope: &ScopeKey, path: &Path, id: String) -> FileState {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            return FileState::Failed;
        };
        let grant = PageGrant::Artifact { artifact_id: id };
        match self
            .0
            .artifacts
            .open_page_file(scope, &grant, name, false)
            .await
        {
            Ok(page) => read_page_file(page, MAX_HTML_BYTES).await,
            Err(PageReadError::TooLarge { .. }) => FileState::TooLarge,
            Err(PageReadError::Denied | PageReadError::NotFound) => FileState::Missing,
        }
    }

    /// Create-time lookup for a comment on rendered HTML: the source lines of
    /// its quote, whatever lines the client sent. `None` when they can't be told.
    pub(crate) async fn html_source_lines(
        &self,
        scope: &ScopeKey,
        t: &TextTarget,
    ) -> Option<LineSpan> {
        let state = match t.path_kind {
            PathKind::Artifact => {
                let path = PathBuf::from(&t.path);
                let id = self.0.artifacts.authorize_read(scope, &path).await?;
                self.read_artifact_page(scope, &path, id).await
            }
            PathKind::Repo => {
                let root = self.scope_root(scope).await?;
                let file = root.join(&t.path);
                tokio::task::spawn_blocking(move || {
                    read_text_blocking(&root, &file, MAX_HTML_BYTES)
                })
                .await
                .unwrap_or(FileState::Failed)
            }
        };
        match state {
            FileState::Text(source) => {
                locate_html_source(&source, &t.quote, &t.prefix, &t.suffix, t.occurrence)
            }
            _ => None,
        }
    }

    /// Re-check the threads on `path` soon: a new thread on an already watched
    /// file gets no watch event of its own.
    pub(crate) fn recheck_path(&self, scope: &ScopeKey, path: PathBuf) {
        self.mark(scope, |d| {
            d.paths.insert(path);
        });
    }
}

#[cfg(test)]
mod fd_root_tests {
    use super::*;

    #[test]
    fn an_fd_opened_through_a_swapped_parent_is_outside_the_root() {
        let d = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(d.path()).unwrap();
        std::fs::create_dir_all(base.join("root")).unwrap();
        std::fs::create_dir_all(base.join("elsewhere")).unwrap();
        std::fs::write(base.join("root/a.txt"), "in").unwrap();
        std::fs::write(base.join("elsewhere/a.txt"), "out").unwrap();
        let root = base.join("root");
        let inside = std::fs::File::open(root.join("a.txt")).unwrap();
        assert!(fd_inside_root(&inside, &root));
        // The check path says `root/sub/a.txt`; `sub` is swapped for a symlink out.
        std::os::unix::fs::symlink(base.join("elsewhere"), root.join("sub")).unwrap();
        let swapped = std::fs::File::open(root.join("sub/a.txt")).unwrap();
        assert!(!fd_inside_root(&swapped, &root));
    }
}
