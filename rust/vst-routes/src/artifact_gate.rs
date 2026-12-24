//! The read gate of the in-root file routes (plan Decision 6).
//!
//! `resolve_inside_worktree`/`resolve_inside_dir` are lexical: a symlink inside
//! the repo can point anywhere. This module adds the canonical check on top:
//!
//! - [`gate_read`] (`get_file`): the canonical target must live under the
//!   canonical root, otherwise it must be a live artifact row of the SCOPE, in
//!   which case the caller serves it through
//!   [`ArtifactsHandle::read_content`] (never `read_file_response`).
//! - [`confine_only`] (`gutter`, `tree`): canonical confinement, no exception.
//! - [`open_files_key`] (open/close-file): an absolute path is accepted only
//!   for a live artifact row.
//!
//! Without an [`ArtifactsHandle`] confinement still applies and the artifact
//! exception is off.

use std::path::{Path, PathBuf};

use vst_artifacts::paths::{confine_to_root, ConfineError};
use vst_artifacts::{ArtifactId, ArtifactsHandle};
use vst_types::artifacts::ScopeKey;
use vst_types::rest::worktrees::ResolveLinkResult;

use crate::resolve_link::{resolve_link_in_root, ResolveLinkError};

/// Where a gated read resolved to.
#[derive(Debug, PartialEq, Eq)]
pub enum Gated {
    /// Canonical path inside the canonical root; safe for the plain reader.
    InRoot(PathBuf),
    /// Outside the root but a live artifact: serve via `read_content(id)`.
    Artifact(ArtifactId),
}

#[derive(Debug, PartialEq, Eq)]
pub enum GateError {
    /// ENOENT on a path that is lexically inside the root: callers keep 404.
    NotFound,
    /// Not allowed (403).
    Denied(String),
}

const NOT_REGULAR_MSG: &str = "Access denied: not a regular file";
const OUTSIDE_MSG: &str = "Access denied: path resolves outside the root";

/// Turn a lexical-resolver result into "lexically inside" (`Some`) or "absolute
/// path outside the root" (`None`, a candidate artifact path). A relative path
/// that escapes lexically (`..`) keeps its original error.
pub fn lexical_or_absolute<E>(
    lexical: Result<PathBuf, E>,
    file_path: &str,
) -> Result<Option<PathBuf>, E> {
    match lexical {
        Ok(p) => Ok(Some(p)),
        Err(_) if Path::new(file_path).is_absolute() => Ok(None),
        Err(e) => Err(e),
    }
}

enum Resolved {
    Inside(PathBuf),
    Outside(PathBuf),
    NotFound,
    Failed,
}

fn resolve_blocking(root: PathBuf, target: PathBuf) -> Resolved {
    match confine_to_root(&root, &target) {
        Ok(canon) => Resolved::Inside(canon),
        Err(ConfineError::NotFound) => Resolved::NotFound,
        Err(ConfineError::Io(_)) => Resolved::Failed,
        Err(ConfineError::Escape) => match std::fs::canonicalize(&target) {
            Ok(c) => Resolved::Outside(c),
            Err(_) => Resolved::Failed,
        },
    }
}

async fn resolve(root: &Path, target: PathBuf) -> Resolved {
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || resolve_blocking(root, target))
        .await
        .unwrap_or(Resolved::Failed)
}

async fn authorize(
    art: Option<&ArtifactsHandle>,
    scope: &ScopeKey,
    canonical: &Path,
) -> Option<ArtifactId> {
    art?.authorize_read(scope, canonical).await
}

/// Gate for `get_file`. `lexical` is `Some(abs)` for a path the lexical check
/// accepted and `None` for an absolute path outside the root.
pub async fn gate_read(
    art: Option<&ArtifactsHandle>,
    scope: &ScopeKey,
    root: &Path,
    file_path: &str,
    lexical: Option<PathBuf>,
) -> Result<Gated, GateError> {
    let absolute_only = lexical.is_none();
    let target = lexical.unwrap_or_else(|| PathBuf::from(file_path));
    match resolve(root, target).await {
        Resolved::Inside(c) => {
            // A FIFO/device inside the repo would block the plain reader forever.
            let probe = c.clone();
            let regular = tokio::task::spawn_blocking(move || std::fs::metadata(probe))
                .await
                .ok()
                .and_then(|r| r.ok())
                .map(|m| m.is_file());
            match regular {
                Some(false) => Err(GateError::Denied(NOT_REGULAR_MSG.to_string())),
                _ => Ok(Gated::InRoot(c)),
            }
        }
        // A missing path that is not under the root must not become an
        // existence oracle for arbitrary absolute paths.
        Resolved::NotFound if absolute_only => Err(GateError::Denied(OUTSIDE_MSG.to_string())),
        Resolved::NotFound => Err(GateError::NotFound),
        Resolved::Failed => Err(GateError::Denied(OUTSIDE_MSG.to_string())),
        Resolved::Outside(c) => match authorize(art, scope, &c).await {
            Some(id) => Ok(Gated::Artifact(id)),
            None => Err(GateError::Denied(OUTSIDE_MSG.to_string())),
        },
    }
}

/// Gate for `gutter` and `tree`: the canonical target must be inside the
/// canonical root, no artifact exception. A missing target passes so the
/// caller's own 404 is unchanged.
pub async fn confine_only(root: &Path, lexical_abs: &Path) -> Result<(), GateError> {
    match resolve(root, lexical_abs.to_path_buf()).await {
        Resolved::Inside(_) | Resolved::NotFound => Ok(()),
        Resolved::Outside(_) | Resolved::Failed => Err(GateError::Denied(OUTSIDE_MSG.to_string())),
    }
}

/// Open-files gate for an absolute path the lexical check refused: returns the
/// canonical absolute path to persist when it is a live artifact of the scope.
pub async fn artifact_open_path(
    art: Option<&ArtifactsHandle>,
    scope: &ScopeKey,
    file_path: &str,
) -> Result<String, GateError> {
    let p = PathBuf::from(file_path);
    let canon = tokio::task::spawn_blocking(move || std::fs::canonicalize(p))
        .await
        .ok()
        .and_then(|r| r.ok());
    let denied = || GateError::Denied(OUTSIDE_MSG.to_string());
    let canon = canon.ok_or_else(denied)?;
    authorize(art, scope, &canon).await.ok_or_else(denied)?;
    Ok(canon.to_string_lossy().to_string())
}

/// `resolve-link` with the artifact exception (plan Decision 3): the pure
/// [`resolve_link_in_root`] stays unchanged; only an `Outside` result for an
/// absolute / `~/` input is re-checked against the scope's live artifact rows.
/// Anything not authorised, missing, or without a handle stays `Outside`
/// (no existence oracle).
pub async fn resolve_link_gated(
    art: Option<&ArtifactsHandle>,
    scope: &ScopeKey,
    root: &Path,
    path: &str,
    cwd: Option<&str>,
    home: &Path,
) -> Result<ResolveLinkResult, ResolveLinkError> {
    let res = resolve_link_in_root(root, path, cwd, home).await?; // validates length/NUL first
    if res != ResolveLinkResult::Outside {
        return Ok(res);
    }
    let t = path.trim();
    let p = match t.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => PathBuf::from(t),
    };
    if !p.is_absolute() {
        return Ok(res);
    }
    let Some(art) = art else { return Ok(res) };
    let Ok(canon) = artifact_open_path(Some(art), scope, &p.to_string_lossy()).await else {
        return Ok(res);
    };
    let canon = PathBuf::from(canon);
    let Ok(meta) = tokio::fs::metadata(&canon).await else {
        return Ok(res);
    };
    if !meta.is_file() {
        return Ok(res);
    }
    Ok(ResolveLinkResult::Artifact {
        path: canon.to_string_lossy().into_owned(),
        size: meta.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use vst_types::artifacts::ArtifactSink;

    #[tokio::test]
    async fn inside_symlink_to_inside_is_allowed_and_outside_is_denied() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join("root");
        let outside = t.path().join("outside");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("docs/a.md"), "a").unwrap();
        std::fs::write(outside.join("secret"), "s").unwrap();
        symlink(root.join("docs/a.md"), root.join("ok")).unwrap();
        symlink(outside.join("secret"), root.join("leak")).unwrap();
        symlink(&outside, root.join("dirleak")).unwrap();
        let scope = ScopeKey::worktree("w");

        let ok = gate_read(None, &scope, &root, "ok", Some(root.join("ok"))).await;
        assert!(matches!(ok, Ok(Gated::InRoot(_))));
        for p in ["leak", "dirleak/secret"] {
            let r = gate_read(None, &scope, &root, p, Some(root.join(p))).await;
            assert!(matches!(r, Err(GateError::Denied(_))), "{p}: {r:?}");
        }
        let missing = gate_read(None, &scope, &root, "nope", Some(root.join("nope"))).await;
        assert_eq!(missing, Err(GateError::NotFound));
        // absolute, outside, not an artifact -> 403 even when it does not exist
        let abs = gate_read(None, &scope, &root, "/definitely/not/here", None).await;
        assert!(matches!(abs, Err(GateError::Denied(_))));
        assert!(confine_only(&root, &root.join("dirleak")).await.is_err());
        assert!(confine_only(&root, &root.join("nope")).await.is_ok());
    }

    #[test]
    fn relative_escape_keeps_its_error() {
        let r: Result<PathBuf, &str> = Err("traversal");
        assert_eq!(lexical_or_absolute(r, "../x"), Err("traversal"));
        let r: Result<PathBuf, &str> = Err("traversal");
        assert_eq!(lexical_or_absolute(r, "/etc/passwd"), Ok(None));
    }

    // --- resolve_link_gated (plan Decision 3) ---

    struct FixedResolver {
        roots: std::collections::HashMap<ScopeKey, PathBuf>,
        vst_home: PathBuf,
    }

    #[async_trait::async_trait]
    impl vst_artifacts::ScopeResolver for FixedResolver {
        async fn scope_root(&self, scope: &ScopeKey) -> Option<PathBuf> {
            self.roots.get(scope).cloned()
        }
        async fn session_scope(&self, _id: &str) -> Option<vst_artifacts::SessionScope> {
            None
        }
        async fn registered_roots(&self) -> Vec<PathBuf> {
            vec![]
        }
        async fn scope_exists(&self, scope: &ScopeKey) -> bool {
            self.roots.contains_key(scope)
        }
        fn vst_home(&self) -> PathBuf {
            self.vst_home.clone()
        }
    }

    struct LinkEnv {
        _dir: tempfile::TempDir,
        base: PathBuf,
        root: PathBuf,
        home: PathBuf,
        art: ArtifactsHandle,
        scope: ScopeKey,
        other: ScopeKey,
    }

    impl LinkEnv {
        async fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let base = std::fs::canonicalize(dir.path()).unwrap();
            let root = base.join("repo");
            let home = base.join("home");
            let vst_home = home.join(".vibe-station");
            for d in [&root, &vst_home, &base.join("db"), &base.join("outside")] {
                std::fs::create_dir_all(d).unwrap();
            }
            let store = vst_store::StoreHandle::open(base.join("db").join("s.sqlite")).unwrap();
            let scope = ScopeKey::worktree("wt-1");
            let other = ScopeKey::worktree("wt-2");
            let roots = [(scope.clone(), root.clone()), (other.clone(), root.clone())]
                .into_iter()
                .collect();
            let art = ArtifactsHandle::new(
                store,
                vst_types::Broadcaster::new(64),
                std::sync::Arc::new(FixedResolver { roots, vst_home }),
            );
            Self {
                _dir: dir,
                base,
                root,
                home,
                art,
                scope,
                other,
            }
        }

        /// Register `path` as an artifact of `scope`.
        async fn register(&self, scope: &ScopeKey, path: &Path) {
            let ctx = vst_types::artifacts::WriteContext {
                home: vst_types::HomeId::Project("prj-1".into()),
                worktree_id: Some(scope.scope_id.clone()),
                session_id: "sess".into(),
                cwd: self.root.clone(),
            };
            self.art.record(
                ctx,
                vec![vst_types::artifacts::FileEffect::write(
                    path.to_string_lossy(),
                )],
            );
            self.art.drain_now().await;
        }

        async fn link(&self, scope: &ScopeKey, input: &str) -> ResolveLinkResult {
            resolve_link_gated(Some(&self.art), scope, &self.root, input, None, &self.home)
                .await
                .unwrap()
        }
    }

    #[tokio::test]
    async fn link_registered_outside_file_is_artifact_absolute_and_tilde() {
        let e = LinkEnv::new().await;
        let report = e.home.join("report.md");
        std::fs::write(&report, "r").unwrap();
        e.register(&e.scope, &report).await;
        let want = ResolveLinkResult::Artifact {
            path: report.to_string_lossy().into_owned(),
            size: 1,
        };
        assert_eq!(e.link(&e.scope, report.to_str().unwrap()).await, want);
        assert_eq!(e.link(&e.scope, "~/report.md").await, want);
    }

    #[tokio::test]
    async fn link_unregistered_other_scope_removed_and_relative_stay_outside() {
        let e = LinkEnv::new().await;
        let reg = e.base.join("outside/reg.md");
        let unreg = e.base.join("outside/unreg.md");
        std::fs::write(&reg, "r").unwrap();
        std::fs::write(&unreg, "u").unwrap();
        e.register(&e.scope, &reg).await;

        assert_eq!(
            e.link(&e.scope, unreg.to_str().unwrap()).await,
            ResolveLinkResult::Outside
        );
        // another scope's artifact is not visible
        assert_eq!(
            e.link(&e.other, reg.to_str().unwrap()).await,
            ResolveLinkResult::Outside
        );
        // relative `..` escape
        assert_eq!(
            e.link(&e.scope, "../outside/reg.md").await,
            ResolveLinkResult::Outside
        );
        // no handle -> outside
        let none = resolve_link_gated(
            None,
            &e.scope,
            &e.root,
            reg.to_str().unwrap(),
            None,
            &e.home,
        )
        .await
        .unwrap();
        assert_eq!(none, ResolveLinkResult::Outside);
        // removed row -> outside
        let id = e.art.list(&e.scope).await.unwrap().items[0].id.clone();
        e.art.remove(&id).await.unwrap();
        assert_eq!(
            e.link(&e.scope, reg.to_str().unwrap()).await,
            ResolveLinkResult::Outside
        );
        // a directory is never an artifact link
        assert_eq!(
            e.link(&e.scope, e.base.join("outside").to_str().unwrap())
                .await,
            ResolveLinkResult::Outside
        );
    }

    #[tokio::test]
    async fn link_in_root_symlink_follows_registration_and_relative_input_stays_outside() {
        let e = LinkEnv::new().await;
        let reg = e.base.join("outside/reg.md");
        let unreg = e.base.join("outside/unreg.md");
        std::fs::write(&reg, "r").unwrap();
        std::fs::write(&unreg, "u").unwrap();
        symlink(&reg, e.root.join("link-reg.md")).unwrap();
        symlink(&unreg, e.root.join("link-unreg.md")).unwrap();
        e.register(&e.scope, &reg).await;

        let abs_unreg = e.root.join("link-unreg.md");
        assert_eq!(
            e.link(&e.scope, abs_unreg.to_str().unwrap()).await,
            ResolveLinkResult::Outside
        );
        let abs_reg = e.root.join("link-reg.md");
        assert_eq!(
            e.link(&e.scope, abs_reg.to_str().unwrap()).await,
            ResolveLinkResult::Artifact {
                path: reg.to_string_lossy().into_owned(),
                size: 1,
            }
        );
        // the same symlinks as RELATIVE input -> outside for both
        assert_eq!(
            e.link(&e.scope, "link-reg.md").await,
            ResolveLinkResult::Outside
        );
        assert_eq!(
            e.link(&e.scope, "link-unreg.md").await,
            ResolveLinkResult::Outside
        );
    }
}
