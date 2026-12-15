//! `resolve-link` / `resolve-refs` core shared by the worktree and project
//! routes and by [`crate::artifact_gate`] (kept out of `worktrees.rs` so the
//! gate no longer depends on the worktree routes).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use vst_scm::{Multi, RemoteClass};
use vst_types::rest::worktrees::{
    ForgeRef, LinkKind, ResolveLinkResult, ResolveRefsBody, ResolveRefsResult,
};

use crate::file_stat::NUL_PROBE_BYTES;
use crate::fs::MAX_PATH_LEN;
use crate::worktrees::resolve_inside_worktree;

/// Most shas one `resolve-refs` call accepts.
const MAX_REF_SHAS: usize = vst_git::commits_exist::MAX_SHAS;

/// Why `resolve-refs` rejected its input (surfaces as a 400).
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum RefsError {
    #[error("at most {MAX_REF_SHAS} shas per request")]
    TooManyShas,
    /// Carries the first 16 characters of the offending value.
    #[error("invalid sha: {0}")]
    InvalidSha(String),
}

/// Shared by the worktree and project `resolve-refs` handlers: validate the
/// shas, confirm which are commits in `git_root`
/// (one git process), and report the forge of `remote_root`'s origin when it
/// is a known GitHub/GitLab remote. Needs no credentials; with no `scm` or an
/// unknown remote `forge` is `None`.
pub(crate) async fn compose_refs(
    scm: Option<&Arc<Multi>>,
    git_root: &Path,
    remote_root: &Path,
    body: &ResolveRefsBody,
) -> Result<ResolveRefsResult, RefsError> {
    if body.shas.len() > MAX_REF_SHAS {
        return Err(RefsError::TooManyShas);
    }
    if let Some(bad) = body.shas.iter().find(|s| !vst_git::is_candidate_sha(s)) {
        return Err(RefsError::InvalidSha(bad.chars().take(16).collect()));
    }
    let commits = vst_git::existing_commits(git_root, &body.shas)
        .await
        .into_iter()
        .collect();
    // No remote, an unsupported host or a failed probe: no forge.
    let forge = match scm {
        Some(scm) => match scm.classify_repo(remote_root).await {
            Ok(RemoteClass::Known(repo)) => repo.web_url().map(|web_url| ForgeRef {
                provider: repo.provider,
                web_url,
            }),
            _ => None,
        },
        None => None,
    };
    Ok(ResolveRefsResult { commits, forge })
}

/// Why `resolve-link` could not answer.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum ResolveLinkError {
    /// Bad `path`/`cwd` input (400); carries the client-facing message.
    #[error("{0}")]
    Invalid(String),
    #[error("root not found")]
    RootMissing,
}

/// Strip `canon_root` from an absolute path given in canonical form; otherwise return it unchanged.
fn strip_canonical_root(p: &str, canon_root: &Path) -> String {
    let path = Path::new(p);
    match path.strip_prefix(canon_root) {
        Ok(r) if path.is_absolute() => r.to_string_lossy().into_owned(),
        _ => p.to_string(),
    }
}

async fn probe_has_nul(path: &Path) -> bool {
    use tokio::io::AsyncReadExt;
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        return false;
    };
    let mut buf = [0u8; NUL_PROBE_BYTES];
    match file.read(&mut buf).await {
        Ok(n) => buf[..n].contains(&0),
        Err(_) => false,
    }
}

/// Pure: never trusts `path`/`cwd`. `home` = daemon $HOME for `~/` expansion.
pub async fn resolve_link_in_root(
    root: &Path,
    path: &str,
    cwd: Option<&str>,
    home: &Path,
) -> Result<ResolveLinkResult, ResolveLinkError> {
    let path = path.trim();
    if path.is_empty() || path.len() > MAX_PATH_LEN || path.contains('\0') {
        return Err(ResolveLinkError::Invalid("invalid path".into()));
    }
    if cwd.is_some_and(|c| c.len() > MAX_PATH_LEN || c.contains('\0')) {
        return Err(ResolveLinkError::Invalid("invalid cwd".into()));
    }
    let Ok(canon_root) = tokio::fs::canonicalize(root).await else {
        return Err(ResolveLinkError::RootMissing);
    };

    // 1. normalise: `~/` expansion, then canonical-root form -> root-relative
    let mut p = path.to_string();
    if let Some(rest) = p.strip_prefix("~/") {
        p = home.join(rest).to_string_lossy().into_owned();
    }
    p = strip_canonical_root(&p, &canon_root);

    // 2. candidates: cwd-relative first (cwd absolute or root-relative; ignored if outside root), then root-relative
    let mut candidates: Vec<PathBuf> = vec![];
    if !Path::new(&p).is_absolute() {
        if let Some(c) = cwd {
            let c = strip_canonical_root(c, &canon_root);
            let c_abs = if Path::new(&c).is_absolute() {
                PathBuf::from(&c)
            } else {
                root.join(&c)
            };
            if let Ok(cwd_in) = resolve_inside_worktree(root, &c_abs.to_string_lossy()) {
                candidates.push(cwd_in.join(&p));
            }
        }
    }
    candidates.push(if Path::new(&p).is_absolute() {
        PathBuf::from(&p)
    } else {
        root.join(&p)
    });

    let mut outside = false;
    for cand in candidates {
        let Ok(abs) = resolve_inside_worktree(root, &cand.to_string_lossy()) else {
            outside = true;
            continue;
        }; // lexical — never `?`
        let Ok(canon) = tokio::fs::canonicalize(&abs).await else {
            continue;
        }; // missing -> next candidate
        if !canon.starts_with(&canon_root) {
            outside = true;
            continue;
        } // symlink escape
        let Ok(meta) = tokio::fs::metadata(&canon).await else {
            continue;
        };
        let kind = if meta.is_dir() {
            LinkKind::Dir
        } else if meta.is_file() {
            LinkKind::File
        } else {
            continue;
        }; // FIFO/socket/device: never read
        let binary = kind == LinkKind::File && probe_has_nul(&canon).await;
        let rel = abs
            .strip_prefix(root)
            .map(|r| r.to_string_lossy().into_owned())
            .unwrap_or_default(); // lexical form, keeps in-root symlink names; "" = root
        return Ok(ResolveLinkResult::Found {
            rel,
            kind,
            size: meta.len(),
            binary,
        });
    }

    Ok(if outside {
        ResolveLinkResult::Outside
    } else {
        ResolveLinkResult::NotFound
    })
}
