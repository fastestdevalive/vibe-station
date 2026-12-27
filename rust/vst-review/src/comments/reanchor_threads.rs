//! One re-anchoring pass over the threads of a scope (the watcher and its passes
//! are [`crate::comments::reanchor`]).

use std::path::{Path, PathBuf};

use vst_store::comment_anchor::ThreadAnchorUpdate;
use vst_types::artifacts::ScopeKey;
use vst_types::comment_anchor::{AnchorState, DiffScope, PathKind};
use vst_types::{Anchor, CommentTarget, CommentThread, TextSurface, TextTarget};

use crate::comments::handle::ReviewHandle;
use crate::comments::reanchor::{Dirty, PassCtx, Watching, MAX_RENAME_HOPS};
use crate::comments::threads::{file_of, source_tag};

/// The file a thread watches: its current key, absolute.
pub(crate) fn thread_path(root: &Path, t: &CommentThread) -> Option<PathBuf> {
    let (_, kind) = file_of(&t.target)?;
    Some(match kind {
        PathKind::Repo => root.join(&t.key),
        PathKind::Artifact => PathBuf::from(&t.key),
    })
}

/// Threads a commit or checkout can change: open diff comments, and repo
/// comments whose file is missing (a later commit may say where it went).
pub(crate) fn follows_git(t: &CommentThread) -> bool {
    let diff = matches!(&t.target, CommentTarget::Text(x) if x.surface == TextSurface::Diff);
    let missing = matches!(file_of(&t.target), Some((_, PathKind::Repo)))
        && t.anchor
            .as_ref()
            .is_some_and(|a| a.state == AnchorState::FileMissing);
    t.resolved_at.is_none() && (diff || missing)
}

/// A text thread being re-anchored.
pub(crate) struct Spot<'a> {
    /// Current file: repo-relative, or absolute for an artifact.
    pub(crate) key: String,
    /// The path before a followed move.
    pub(crate) moved_from: Option<String>,
    pub(crate) text: &'a TextTarget,
}

impl Spot<'_> {
    pub(crate) fn abs_path(&self, root: &Path) -> PathBuf {
        match self.text.path_kind {
            PathKind::Repo => root.join(&self.key),
            PathKind::Artifact => PathBuf::from(&self.key),
        }
    }

    /// The base of a branch-diff comment.
    pub(crate) fn base_sha(&self) -> Option<String> {
        let diff = self.text.diff.as_ref()?;
        diff.base_sha
            .clone()
            .filter(|_| diff.scope == DiffScope::Branch)
    }
}

/// `None` for a plain anchored thread that never moved.
pub(crate) fn anchor_of(a: Anchor) -> Option<Anchor> {
    let plain = a.state == AnchorState::Anchored && a.lines.is_none() && a.moved_from.is_none();
    (!plain).then_some(a)
}

/// The anchor of a file-backed spot: the file as it was when commented, or not.
fn region_anchor(t: &CommentThread, path: &Path, moved_from: Option<String>) -> Option<Anchor> {
    let tag = match &t.target {
        CommentTarget::Page(r) | CommentTarget::Video(r) | CommentTarget::Device(r) => {
            r.source_tag.as_deref()
        }
        _ => None,
    };
    let state = match (source_tag(path), tag) {
        (None, _) => AnchorState::FileMissing,
        (Some(now), Some(then)) if now != then => AnchorState::Outdated,
        _ => AnchorState::Anchored,
    };
    anchor_of(Anchor {
        state,
        reason: None,
        lines: None,
        moved_from,
    })
}

impl ReviewHandle {
    /// The file-backed threads of a scope, resolved ones too.
    pub(crate) async fn watched_threads(&self, scope: &ScopeKey) -> Option<Vec<CommentThread>> {
        match self.0.store.list_comment_threads(scope, false, None).await {
            Ok(mut t) => {
                t.retain(|t| file_of(&t.target).is_some());
                Some(t)
            }
            Err(e) => {
                tracing::warn!(scope_id = %scope.scope_id, "[vst] listing threads failed: {e}");
                None
            }
        }
    }

    /// Re-anchor the threads of the pass's scope that `dirty` touches; returns
    /// how many changed.
    pub(crate) async fn reanchor_threads(
        &self,
        w: &Watching,
        ctx: &mut PassCtx,
        dirty: &Dirty,
    ) -> usize {
        let scope = ctx.scope.clone();
        let Some(threads) = self.watched_threads(&scope).await else {
            return 0;
        };
        let mut updates = Vec::new();
        if let Some(oldest) = threads.iter().map(|t| &t.created_at).min() {
            ctx.oldest.clone_from(oldest);
        }
        for mut t in threads {
            let mut moved_from = t.anchor.as_ref().and_then(|a| a.moved_from.clone());
            let mut moved = false;
            if matches!(file_of(&t.target), Some((_, PathKind::Artifact))) {
                for _ in 0..MAX_RENAME_HOPS {
                    let Some((_, to)) = dirty.moves.iter().find(|(f, _)| f == Path::new(&t.key))
                    else {
                        break;
                    };
                    let to = to.to_string_lossy().into_owned();
                    moved_from = Some(std::mem::replace(&mut t.key, to));
                    moved = true;
                }
            }
            let Some(path) = thread_path(&ctx.root, &t) else {
                continue;
            };
            let hit = dirty.all
                || moved
                || dirty.paths.contains(&path)
                || (dirty.git && follows_git(&t))
                || (dirty.artifacts && matches!(file_of(&t.target), Some((_, PathKind::Artifact))));
            if !hit {
                continue;
            }
            self.remember_file(path.clone()).await;
            ctx.commented_at.clone_from(&t.created_at);
            if t.resolved_at.is_some() {
                updates.extend(self.follow_resolved(ctx, t, path, moved_from, moved).await);
                continue;
            }
            let CommentTarget::Text(x) = &t.target else {
                // A file-backed page, video or device follows a rename too.
                let mut path = path;
                if let Some((_, kind)) = file_of(&t.target).filter(|_| !path.is_file()) {
                    let found = self
                        .follow_file(ctx, &t.key, kind, moved_from.as_deref(), None)
                        .await;
                    if let Some(to) = found {
                        moved_from = Some(std::mem::replace(&mut t.key, to));
                        if let Some(p) = thread_path(&ctx.root, &t) {
                            self.remember_file(p.clone()).await;
                            path = p;
                        }
                    }
                }
                updates.push(ThreadAnchorUpdate {
                    anchor: region_anchor(&t, &path, moved_from),
                    key: t.key.clone(),
                    id: t.id.clone(),
                });
                continue;
            };
            let mut spot = Spot {
                key: t.key.clone(),
                moved_from,
                text: x,
            };
            let Some(found) = self.anchor_one(w, ctx, &mut spot).await else {
                continue;
            };
            if spot.key != t.key {
                self.remember_file(spot.abs_path(&ctx.root)).await;
            }
            updates.push(ThreadAnchorUpdate {
                id: t.id.clone(),
                anchor: anchor_of(Anchor {
                    state: found.anchor,
                    reason: found.reason.map(|r| r.as_str().to_string()),
                    lines: found.current,
                    moved_from: spot.moved_from,
                }),
                key: spot.key,
            });
        }
        match self.0.store.apply_thread_anchors(updates).await {
            Ok(changed) => {
                self.push_threads(&changed);
                changed.len()
            }
            Err(e) => {
                tracing::warn!("[vst] thread anchor write failed: {e}");
                0
            }
        }
    }

    /// A resolved thread keeps its anchor; only its key follows the file, so an
    /// old card opens it.
    async fn follow_resolved(
        &self,
        ctx: &mut PassCtx,
        mut t: CommentThread,
        path: PathBuf,
        mut moved_from: Option<String>,
        moved: bool,
    ) -> Option<ThreadAnchorUpdate> {
        if !moved {
            let (_, kind) = file_of(&t.target)?;
            if path.exists() {
                return None;
            }
            let base_sha = match &t.target {
                CommentTarget::Text(x) => x.diff.as_ref().and_then(|d| d.base_sha.clone()),
                _ => None,
            };
            let to = self
                .follow_file(ctx, &t.key, kind, moved_from.as_deref(), base_sha)
                .await?;
            moved_from = Some(std::mem::replace(&mut t.key, to));
        }
        self.remember_file(thread_path(&ctx.root, &t)?).await;
        let mut anchor = t.anchor.take().unwrap_or(Anchor {
            state: AnchorState::Anchored,
            reason: None,
            lines: None,
            moved_from: None,
        });
        if anchor.state == AnchorState::FileMissing {
            anchor.state = AnchorState::Anchored;
            anchor.reason = None;
        }
        anchor.moved_from = moved_from;
        Some(ThreadAnchorUpdate {
            id: t.id,
            key: t.key,
            anchor: anchor_of(anchor),
        })
    }
}
