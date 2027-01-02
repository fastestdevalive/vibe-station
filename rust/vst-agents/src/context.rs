//! Agent context — the thing an agent session runs *in* (ports
//! `services/context.ts`). Completes the direct-vs-worktree resolution and the
//! VST_* env builder that `paths.rs` (the path-derivation half, adopted from
//! 04a) does not cover. A direct context resolves to its project — no
//! fabricated worktree, no null to misread.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Duration;

use vst_types::{ProjectRecord, SessionHome, SessionRecord, WorktreeRecord};

use crate::home::{home_dir, is_overridden};
use crate::paths::Paths;

/// Error returned by [`validate_dir`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DirValidationError {
    /// `dir` is absolute, contains `..`, or resolves outside `scope_root` (e.g. symlink escape).
    OutsideCheckout(String),
    /// `dir` does not exist or is not a folder.
    NotFound(String),
}

impl DirValidationError {
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::OutsideCheckout(_) => "dir_outside_checkout",
            Self::NotFound(_) => "dir_not_found",
        }
    }
}

impl std::fmt::Display for DirValidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::OutsideCheckout(msg) | Self::NotFound(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for DirValidationError {}

/// Lexically validate and normalize a scope-relative `dir` without touching the filesystem.
pub fn normalize_dir_syntax(raw_dir: &str) -> Result<String, DirValidationError> {
    if raw_dir.is_empty() {
        return Ok(String::new());
    }
    if Path::new(raw_dir).is_absolute() || raw_dir.starts_with('/') || raw_dir.starts_with('\\') {
        return Err(DirValidationError::OutsideCheckout(
            "dir must be relative to the scope root".to_string(),
        ));
    }
    let mut parts: Vec<String> = Vec::new();
    for comp in Path::new(raw_dir).components() {
        match comp {
            Component::Normal(s) => {
                let s = s.to_str().ok_or_else(|| {
                    DirValidationError::OutsideCheckout("dir must be valid UTF-8".to_string())
                })?;
                if s.contains('\\') {
                    return Err(DirValidationError::OutsideCheckout(
                        "dir cannot contain backslashes".to_string(),
                    ));
                }
                parts.push(s.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(DirValidationError::OutsideCheckout(
                    "dir cannot escape the scope root".to_string(),
                ));
            }
        }
    }
    Ok(parts.join("/"))
}

/// Validate a scope-relative subfolder `dir` against `scope_root`.
///
/// An empty (or `"."`) `dir` normalizes to `""` without touching disk.
/// Non-empty `dir` must be relative, have no `..` components, exist as a
/// directory, and canonicalize inside canonical `scope_root`.
pub fn validate_dir(scope_root: &Path, raw_dir: &str) -> Result<String, DirValidationError> {
    let normalized = normalize_dir_syntax(raw_dir)?;
    if normalized.is_empty() {
        return Ok(String::new());
    }
    let canon_root = std::fs::canonicalize(scope_root).map_err(|_| {
        DirValidationError::NotFound(format!(
            "Scope root does not exist: {}",
            scope_root.display()
        ))
    })?;
    let target = scope_root.join(&normalized);
    let meta = std::fs::metadata(&target).map_err(|_| {
        DirValidationError::NotFound(format!("Folder does not exist: {normalized}"))
    })?;
    if !meta.is_dir() {
        return Err(DirValidationError::NotFound(format!(
            "Path is not a folder: {normalized}"
        )));
    }
    let canon_target = std::fs::canonicalize(&target).map_err(|_| {
        DirValidationError::NotFound(format!("Folder does not exist: {normalized}"))
    })?;
    let rel = canon_target.strip_prefix(&canon_root).map_err(|_| {
        DirValidationError::OutsideCheckout(format!(
            "Folder resolves outside scope root: {normalized}"
        ))
    })?;
    let mut canon_parts = Vec::new();
    for c in rel.components() {
        if let Component::Normal(s) = c {
            if let Some(st) = s.to_str() {
                canon_parts.push(st);
            }
        }
    }
    Ok(canon_parts.join("/"))
}

/// [`validate_dir`], creating the folder first when it is missing. For starting
/// a session: nothing is created outside `scope_root` or under `.git`, and the
/// scope root itself is never created.
pub fn ensure_dir(scope_root: &Path, raw_dir: &str) -> Result<String, DirValidationError> {
    let normalized = normalize_dir_syntax(raw_dir)?;
    if normalized.is_empty() {
        return Ok(String::new());
    }
    let refuse_git = |path: &Path| {
        let git = path
            .components()
            .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"));
        if git {
            return Err(DirValidationError::OutsideCheckout(format!(
                "Folder cannot be inside .git: {normalized}"
            )));
        }
        Ok(())
    };
    refuse_git(Path::new(&normalized))?;
    let canon_root = std::fs::canonicalize(scope_root).map_err(|_| {
        DirValidationError::NotFound(format!(
            "Scope root does not exist: {}",
            scope_root.display()
        ))
    })?;
    // Checked before creating anything: a symlink on the way must not lead out.
    let mut existing = scope_root.to_path_buf();
    for part in Path::new(&normalized).components() {
        let next = existing.join(part);
        if std::fs::symlink_metadata(&next).is_err() {
            break;
        }
        existing = next;
    }
    let canon_existing = std::fs::canonicalize(&existing).map_err(|_| {
        DirValidationError::NotFound(format!("Folder does not exist: {normalized}"))
    })?;
    let inside = canon_existing.strip_prefix(&canon_root).map_err(|_| {
        DirValidationError::OutsideCheckout(format!(
            "Folder resolves outside scope root: {normalized}"
        ))
    })?;
    refuse_git(inside)?;
    // A file in the way fails here or in `validate_dir`.
    std::fs::create_dir_all(scope_root.join(&normalized))
        .map_err(|_| DirValidationError::NotFound(format!("Path is not a folder: {normalized}")))?;
    validate_dir(scope_root, &normalized)
}

/// Recreate a Vibe's working folder if it was deleted from disk; `true` means
/// it had to. The daemon made that folder, so it may make it again. Project
/// checkouts are the user's and are never created here.
pub fn ensure_home_folder(home: &SessionHome) -> Result<bool, String> {
    let SessionHome::Vibe(vibe) = home else {
        return Ok(false);
    };
    let folder = Path::new(&vibe.folder);
    if folder.is_dir() {
        return Ok(false);
    }
    if folder.exists() {
        return Err(format!(
            "Vibe folder path is not a folder: {}",
            folder.display()
        ));
    }
    std::fs::create_dir_all(folder)
        .map_err(|e| format!("cannot recreate Vibe folder {}: {e}", folder.display()))?;
    Ok(true)
}

/// Which directory on disk a Vibe's folder is. A process started before the
/// folder was deleted and recreated sits in another one.
///
/// The directory is kept open while this value lives: Linux hands a freed inode
/// number to the next directory created, which would make a recreated folder
/// look unchanged.
#[derive(Clone, Debug)]
pub struct HomeFolderId {
    dev_ino: (u64, u64),
    _pin: Option<std::sync::Arc<std::fs::File>>,
}

impl PartialEq for HomeFolderId {
    fn eq(&self, other: &Self) -> bool {
        self.dev_ino == other.dev_ino
    }
}

/// `None` for a project home, a missing folder or a non-Unix host.
pub fn home_folder_id(home: &SessionHome) -> Option<HomeFolderId> {
    let SessionHome::Vibe(vibe) = home else {
        return None;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let pin = std::fs::File::open(&vibe.folder).ok();
        // Read the identity from the pinned directory itself when possible.
        let meta = match &pin {
            Some(dir) => dir.metadata(),
            None => std::fs::metadata(&vibe.folder),
        };
        meta.ok().map(|m| HomeFolderId {
            dev_ino: (m.dev(), m.ino()),
            _pin: pin.map(std::sync::Arc::new),
        })
    }
    #[cfg(not(unix))]
    {
        let _ = vibe;
        None
    }
}

/// Serializable reference to a context.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AgentContextRef {
    Worktree {
        project_id: String,
        worktree_id: String,
    },
    Project {
        project_id: String,
    },
    Vibe {
        vibe_id: String,
    },
}

/// A ref resolved against the project/vibe store. Never persisted — always computed.
pub struct ResolvedContext {
    pub ref_: AgentContextRef,
    pub home: SessionHome,
    /// None ⇔ ref is Project or Vibe. Gate on this; never fabricate one.
    pub worktree: Option<WorktreeRecord>,
    /// Root of the scope: the worktree checkout, project dir, or vibe folder.
    pub scope_root: String,
    /// Where the agent actually runs: `scope_root` joined with `dir`.
    pub cwd: String,
}

/// Join a scope root with a scope-relative `dir` (`""` returns `scope_root`).
pub fn join_scope_dir(scope_root: &Path, dir: &str) -> PathBuf {
    if dir.is_empty() {
        scope_root.to_path_buf()
    } else {
        scope_root.join(dir)
    }
}

/// Derive the scope root path for a `(SessionHome, Option<&WorktreeRecord>)`.
pub fn scope_root_for_home(home: &SessionHome, worktree: Option<&WorktreeRecord>) -> PathBuf {
    let paths = Paths::default();
    match home {
        SessionHome::Project(project) => match worktree {
            Some(w) => paths.worktree_path(&project.id, &w.id),
            None => PathBuf::from(&project.absolute_path),
        },
        SessionHome::Vibe(vibe) => PathBuf::from(&vibe.folder),
    }
}

/// Resolve directly from records already in hand — the only resolver the spawn
/// and resume paths need.
pub fn resolved_context_of_home(
    home: SessionHome,
    worktree: Option<WorktreeRecord>,
    dir: &str,
) -> ResolvedContext {
    let ref_ = match &home {
        SessionHome::Project(project) => match &worktree {
            Some(w) => AgentContextRef::Worktree {
                project_id: project.id.clone(),
                worktree_id: w.id.clone(),
            },
            None => AgentContextRef::Project {
                project_id: project.id.clone(),
            },
        },
        SessionHome::Vibe(vibe) => AgentContextRef::Vibe {
            vibe_id: vibe.id.clone(),
        },
    };
    let scope_root_pb = scope_root_for_home(&home, worktree.as_ref());
    let cwd_pb = join_scope_dir(&scope_root_pb, dir);
    ResolvedContext {
        ref_,
        home,
        worktree,
        scope_root: scope_root_pb.display().to_string(),
        cwd: cwd_pb.display().to_string(),
    }
}

/// Convenience wrapper for project-owned contexts.
pub fn resolved_context_of(
    project: ProjectRecord,
    worktree: Option<WorktreeRecord>,
    dir: &str,
) -> ResolvedContext {
    resolved_context_of_home(SessionHome::Project(project), worktree, dir)
}

/// Per-session data dir for this context (routes to worktree, direct, or vibe family).
pub fn session_data_dir_for(ctx: &ResolvedContext, session_id: &str) -> String {
    let paths = Paths::default();
    match &ctx.home {
        SessionHome::Project(project) => match &ctx.worktree {
            Some(w) => paths
                .session_data_dir(&project.id, &w.id, session_id)
                .display()
                .to_string(),
            None => paths
                .direct_session_data_dir(&project.id, session_id)
                .display()
                .to_string(),
        },
        SessionHome::Vibe(vibe) => paths
            .vibe_session_data_dir(&vibe.id, session_id)
            .display()
            .to_string(),
    }
}

/// `<sessionDataDir>/system-prompt.md` for this context.
pub fn system_prompt_path_for(ctx: &ResolvedContext, session_id: &str) -> String {
    let paths = Paths::default();
    match &ctx.home {
        SessionHome::Project(project) => match &ctx.worktree {
            Some(w) => paths
                .system_prompt_path(&project.id, &w.id, session_id)
                .display()
                .to_string(),
            None => paths
                .direct_system_prompt_path(&project.id, session_id)
                .display()
                .to_string(),
        },
        SessionHome::Vibe(vibe) => paths
            .vibe_system_prompt_path(&vibe.id, session_id)
            .display()
            .to_string(),
    }
}

/// `<sessionDataDir>/opencode-config.json` for this context.
pub fn opencode_config_path_for(ctx: &ResolvedContext, session_id: &str) -> String {
    let paths = Paths::default();
    match &ctx.home {
        SessionHome::Project(project) => match &ctx.worktree {
            Some(w) => paths
                .opencode_config_path(&project.id, &w.id, session_id)
                .display()
                .to_string(),
            None => paths
                .direct_opencode_config_path(&project.id, session_id)
                .display()
                .to_string(),
        },
        SessionHome::Vibe(vibe) => paths
            .vibe_opencode_config_path(&vibe.id, session_id)
            .display()
            .to_string(),
    }
}

/// Fallback PATH when the daemon's `PATH` env var is absent.
const FALLBACK_PATH: &str = "/usr/local/bin:/usr/bin:/bin";

/// Marker delimiters wrapping the `$PATH` value printed by the captured
/// interactive shell (Decision 2). Guard against rc-file noise on stdout.
const PATH_MARKER: &str = "__VST_PATH__";

/// Cached effective PATH (daemon PATH + unseen interactive-shell dirs). Warmed
/// on daemon startup (1.5) so the 5s shell capture never blocks a spawn.
static EFFECTIVE_PATH: OnceLock<String> = OnceLock::new();

/// The effective `PATH` an agent process should run under: the daemon's own
/// `PATH` first (order wins), with directories from the user's interactive
/// shell appended when they are not already present. Computed once and cached;
/// see `capture_shell_path` for the capture rules.
pub fn effective_path() -> String {
    EFFECTIVE_PATH.get_or_init(capture_effective_path).clone()
}

/// Merge `extra` into `base`, keeping `base`'s order (daemon PATH wins) and
/// appending unseen `extra` dirs. Empty and relative entries (`.`, `bin`, …)
/// are dropped; entries are deduped keeping the first occurrence.
pub fn merge_paths(base: &str, extra: &str) -> String {
    let mut seen: Vec<String> = Vec::new();
    let mut push = |entry: &str| {
        let entry = entry.trim();
        if entry.is_empty() || !entry.starts_with('/') {
            return;
        }
        if !seen.iter().any(|s| s == entry) {
            seen.push(entry.to_string());
        }
    };
    for e in base.split(':') {
        push(e);
    }
    for e in extra.split(':') {
        push(e);
    }
    seen.join(":")
}

/// Extract the `$PATH` value from a `$SHELL -ilc` capture, ignoring any noise
/// printed before/after the `__VST_PATH__...__VST_PATH__` markers. Returns
/// `None` when no marker pair is present or the captured path is empty.
pub fn parse_marked_path(output: &str) -> Option<String> {
    let start = output.find(PATH_MARKER)?;
    let rest = &output[start + PATH_MARKER.len()..];
    let end = rest.find(PATH_MARKER)?;
    let path = &rest[..end];
    if path.trim().is_empty() {
        return None;
    }
    Some(path.to_string())
}

/// Run `script` under the user's interactive login shell (`$SHELL -ilc`, own
/// process group, `timeout` thread timeout, stdin/stderr nulled) and return its
/// stdout. `None` on any failure (SHELL unset, overridden home, timeout).
/// On timeout the whole process group is killed (a hung rc file or a
/// backgrounded grandchild holding stdout).
fn run_interactive_shell(script: &str, timeout: Duration) -> Option<String> {
    if is_overridden() {
        return None;
    }
    let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty())?;

    let (out, _) =
        crate::cli_version::run_bounded(Command::new(&shell).args(["-ilc", script]), timeout)?;
    Some(out)
}

/// Capture the user's interactive-shell PATH once. On any failure falls back to
/// the daemon PATH.
fn capture_shell_path() -> Option<String> {
    let out = run_interactive_shell(
        r#"printf '__VST_PATH__%s__VST_PATH__' "$PATH""#,
        Duration::from_secs(5),
    )?;
    parse_marked_path(&out)
}

const CMD_MARKER: &str = "__VST_CMD__";

/// Ask the user's interactive shell what `name` resolves to (`command -v`): an
/// executable path, or `alias name='…'` for an alias — which a daemon can never
/// see. Returns the raw text between markers (rc-file noise stripped); the
/// caller must validate it and must never feed it to a shell. `name` is
/// restricted to `[A-Za-z0-9._-]` so it cannot inject shell syntax.
pub fn shell_command_v(name: &str, timeout: Duration) -> Option<String> {
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return None;
    }
    let script = format!(r#"printf '{CMD_MARKER}%s{CMD_MARKER}' "$(command -v {name})""#);
    let out = run_interactive_shell(&script, timeout)?;
    let rest = &out[out.find(CMD_MARKER)? + CMD_MARKER.len()..];
    let text = &rest[..rest.find(CMD_MARKER)?];
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// Package-manager bin dirs a GUI-launched daemon (launchd PATH
/// `/usr/bin:/bin:/usr/sbin:/sbin`) never inherits, appended last when they
/// exist. They only matter when the shell capture failed or timed out: the
/// result is cached for the daemon's lifetime, and without them a slow rc file
/// at boot would leave Homebrew's tmux/gh unreachable until a restart.
const WELL_KNOWN_BIN_DIRS: &[&str] = &[
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
];

/// Pure core of the effective PATH: `daemon` order wins, then unseen dirs from
/// the interactive `shell` capture (if any), then unseen `fallback_dirs`.
#[must_use]
pub fn compose_effective_path(daemon: &str, shell: Option<&str>, fallback_dirs: &[&str]) -> String {
    let merged = merge_paths(daemon, shell.unwrap_or(""));
    merge_paths(&merged, &fallback_dirs.join(":"))
}

fn capture_effective_path() -> String {
    let daemon_path = std::env::var("PATH").unwrap_or_else(|_| FALLBACK_PATH.to_string());
    let shell_path = capture_shell_path();
    let fallback: Vec<&str> = WELL_KNOWN_BIN_DIRS
        .iter()
        .copied()
        .filter(|d| std::path::Path::new(d).is_dir())
        .collect();
    compose_effective_path(&daemon_path, shell_path.as_deref(), &fallback)
}

/// Options for `build_vst_env`.
pub struct BuildVstEnvOptions {
    pub home: SessionHome,
    /// None for a direct session or Vibe chat — VST_WORKTREE is omitted entirely.
    pub worktree: Option<WorktreeRecord>,
    pub session: SessionRecord,
    pub daemon_port: u16,
}

/// The single source of "which VST_* vars does an agent process get"
/// (subagent-ux-v2 Decision 1). Callers merge this UNDER their plugin's own
/// env so the plugin keeps the last word on its own vars.
pub fn build_vst_env(opts: &BuildVstEnvOptions) -> HashMap<String, String> {
    build_vst_env_with_effective_path(opts, &effective_path())
}

fn build_vst_env_with_effective_path(
    opts: &BuildVstEnvOptions,
    effective: &str,
) -> HashMap<String, String> {
    let vst_bin_dir = home_dir()
        .join(".vibe-station")
        .join("bin")
        .display()
        .to_string();
    let paths = Paths::default();
    let vst_data_dir = match &opts.home {
        SessionHome::Project(p) => paths.project_dir(&p.id).display().to_string(),
        SessionHome::Vibe(v) => paths.vibe_sessions_dir(&v.id).display().to_string(),
    };
    // effective_path() may already contain vst_bin_dir (if daemon PATH did);
    // merge_paths prepends it once so it always wins without duplicating it.
    let path_env = merge_paths(&vst_bin_dir, effective);

    let scope_root = scope_root_for_home(&opts.home, opts.worktree.as_ref())
        .display()
        .to_string();
    let mut env = HashMap::new();
    env.insert("VST_SESSION".to_string(), opts.session.id.clone());
    env.insert("VST_SPAWN_TOKEN".to_string(), opts.session.id.clone());
    env.insert("VST_SCOPE_ROOT".to_string(), scope_root);
    match &opts.home {
        SessionHome::Project(p) => {
            if let Some(w) = &opts.worktree {
                env.insert("VST_WORKTREE".to_string(), w.id.clone());
            }
            env.insert("VST_PROJECT".to_string(), p.id.clone());
        }
        SessionHome::Vibe(v) => {
            env.insert("VST_VIBE".to_string(), v.id.clone());
        }
    }
    env.insert("VST_DATA_DIR".to_string(), vst_data_dir);
    // Never emit port 0: a caller with no live server handle passes 0, and an
    // agent with VST_DAEMON_URL=http://127.0.0.1:0 cannot reach the daemon.
    // resolveDaemonPort() falls back to the registered/persisted port — that
    // registry lives daemon-side; here we only emit a URL for a live port.
    if opts.daemon_port > 0 {
        env.insert(
            "VST_DAEMON_URL".to_string(),
            format!("http://127.0.0.1:{}", opts.daemon_port),
        );
    }
    env.insert("PATH".to_string(), path_env);
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_dir_creates_only_inside_the_scope_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("root");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        std::fs::write(root.join("file"), "").unwrap();

        assert_eq!(ensure_dir(&root, "a/b/c").unwrap(), "a/b/c");
        assert!(root.join("a/b/c").is_dir());

        assert!(ensure_dir(&root, "link/new").is_err());
        assert!(!outside.join("new").exists());
        assert!(ensure_dir(&root, ".git/new").is_err());
        assert!(!root.join(".git").exists());
        assert!(ensure_dir(&root, "file/new").is_err());
        assert!(ensure_dir(&root, "file").is_err());
        assert!(ensure_dir(&tmp.path().join("gone"), "a").is_err());
        assert!(!tmp.path().join("gone").exists());
    }

    #[test]
    fn ensure_home_folder_recreates_only_a_missing_vibe_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("vibes/scout");
        let vibe = |folder: &Path| {
            SessionHome::Vibe(vst_types::VibeRecord {
                id: "v1".into(),
                name: "Scout".into(),
                icon: "bot".into(),
                folder: folder.display().to_string(),
                default_cli: vst_types::CliId::Claude,
                default_mode_id: None,
                default_model: None,
                pinned_at: None,
                created_at: "2026-01-01T00:00:00.000Z".into(),
                last_activity_at: None,
                chats: vec![],
            })
        };
        assert_eq!(ensure_home_folder(&vibe(&folder)), Ok(true));
        assert!(folder.is_dir());
        assert_eq!(ensure_home_folder(&vibe(&folder)), Ok(false));
        let file = tmp.path().join("file");
        std::fs::write(&file, "x").unwrap();
        assert!(ensure_home_folder(&vibe(&file)).is_err());
    }

    #[test]
    fn merge_paths_appends_unseen_and_dedupes() {
        assert_eq!(merge_paths("/a:/b", "/b:/c"), "/a:/b:/c");
    }

    #[test]
    fn merge_paths_empty_extra_returns_base() {
        assert_eq!(merge_paths("/a:/b", ""), "/a:/b");
    }

    #[test]
    fn merge_paths_drops_empty_and_relative_entries() {
        assert_eq!(merge_paths("/a::/b", "/c:.:bin"), "/a:/b:/c");
    }

    #[test]
    fn compose_effective_path_launchd_daemon_gains_shell_then_fallback_dirs() {
        // GUI-launched daemon: launchd PATH, shell capture has Homebrew.
        assert_eq!(
            compose_effective_path(
                "/usr/bin:/bin",
                Some("/opt/homebrew/bin:/usr/bin:/home/u/.local/bin"),
                &["/opt/homebrew/bin", "/usr/local/bin"],
            ),
            "/usr/bin:/bin:/opt/homebrew/bin:/home/u/.local/bin:/usr/local/bin"
        );
    }

    #[test]
    fn compose_effective_path_failed_capture_still_gets_fallback_dirs() {
        assert_eq!(
            compose_effective_path("/usr/bin:/bin", None, &["/opt/homebrew/bin"]),
            "/usr/bin:/bin:/opt/homebrew/bin"
        );
    }

    #[test]
    fn compose_effective_path_no_fallback_keeps_daemon_then_shell() {
        assert_eq!(
            compose_effective_path("/a:/b", Some("/b:/c:/a"), &[]),
            "/a:/b:/c"
        );
    }

    #[test]
    fn parse_marked_path_extracts_between_markers() {
        let out = "some rc noise\n__VST_PATH__/x:/y__VST_PATH__tail\n";
        assert_eq!(parse_marked_path(out), Some("/x:/y".to_string()));
    }

    #[test]
    fn parse_marked_path_no_markers_yields_none() {
        assert_eq!(parse_marked_path("no markers here"), None);
        assert_eq!(parse_marked_path(""), None);
    }

    #[test]
    fn parse_marked_path_empty_between_markers_yields_none() {
        assert_eq!(parse_marked_path("__VST_PATH____VST_PATH__"), None);
    }

    #[test]
    fn build_vst_env_deduplicates_vst_bin_dir() {
        let vst_bin_dir = home_dir()
            .join(".vibe-station")
            .join("bin")
            .display()
            .to_string();
        let project = ProjectRecord {
            id: "proj-1".into(),
            absolute_path: "/tmp/proj".into(),
            prefix: "proj-1".into(),
            is_git: true,
            default_branch: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            direct_sessions: vec![],
            direct_session_seq: None,
            worktrees: vec![],
            next_worktree_num: None,
            lsp_enabled: None,
            open_files: vec![],
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
        };
        let session = SessionRecord {
            id: "sess-1".into(),
            home: vst_types::HomeId::Project("proj-1".into()),
            worktree_id: None,
            is_main: true,
            sort_order: 0.0,
            r#type: vst_types::SessionType::Agent,
            mode_id: None,
            mode_icon: None,
            account_id: None,
            name: None,
            name_source: None,
            tmux_name: String::new(),
            use_tmux: false,
            channel: None,
            lifecycle: vst_types::SessionLifecycle {
                state: vst_types::LifecycleState::Idle,
                reason: None,
                last_transition_at: "2026-01-01T00:00:00.000Z".into(),
            },
            transcript_ref: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: None,
            pinned_at: None,
            initial_prompt: None,
            draft_prompt: None,
            draft_config: None,
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            parent_session_id: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: String::new(),
            cli: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        };
        let opts = BuildVstEnvOptions {
            home: SessionHome::Project(project),
            worktree: None,
            session,
            daemon_port: 0,
        };
        let effective = format!("/usr/bin:{vst_bin_dir}:/bin:{vst_bin_dir}");
        let env = build_vst_env_with_effective_path(&opts, &effective);
        let path_entries: Vec<&str> = env["PATH"].split(':').collect();
        assert_eq!(path_entries.first().copied(), Some(vst_bin_dir.as_str()));
        assert_eq!(
            path_entries.iter().filter(|&&d| d == vst_bin_dir).count(),
            1
        );
        assert_eq!(path_entries, vec![vst_bin_dir.as_str(), "/usr/bin", "/bin"]);
    }
}
