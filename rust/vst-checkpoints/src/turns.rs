//! The life of one turn: snapshot before, note what the agent's tools report,
//! snapshot after, and keep the paths that differ with a verdict on each.
//!
//! Nothing here fails a turn: a problem is stored as the row's `off` reason.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use vst_types::artifacts::{FileEffect, FileOp, ScopeKey};
use vst_types::{
    AsyncResult, CheckpointOff, CheckpointScope, FileEntry, ToolDiff, TreeId, TurnChange,
    TurnCheckpoints,
};

use crate::replay::{explained, lineage, Content, Op, Step};
use crate::repo::{CheckpointRepo, TreeChange};
use crate::snapshot::{resolve_root, tracked_ignored};
use crate::{lock, CheckpointError, CheckpointService};

/// Past this many bytes of diffs in one turn, nothing counts as explained.
const MAX_DIFF_BYTES: usize = 16 * 1024 * 1024;

/// A turn between `begin` and `finish`.
pub(crate) struct OpenTurn {
    repo_key: String,
    root: PathBuf,
    excludes: Vec<String>,
    before: TreeId,
    ops: Vec<Op>,
    diff_bytes: usize,
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

impl TurnCheckpoints for CheckpointService {
    fn release(&self, session: String) -> AsyncResult<()> {
        let this = self.clone();
        Box::pin(async move {
            if let Err(e) = this.release_session(&session).await {
                tracing::warn!(session, error = %e, "checkpoints not released");
            }
        })
    }

    fn release_scope(&self, scope: ScopeKey) -> AsyncResult<()> {
        let this = self.clone();
        Box::pin(async move {
            if let Err(e) = this.free_scope(&scope).await {
                tracing::warn!(scope_id = %scope.scope_id, error = %e, "checkpoints not freed");
            }
        })
    }

    fn begin(&self, scope: CheckpointScope, session: String, turn: String) -> AsyncResult<()> {
        let this = self.clone();
        Box::pin(async move {
            if let Err(e) = this.begin_turn(scope, &session, &turn).await {
                tracing::warn!(session, turn, error = %e, "checkpoint not started");
                this.turn_off(&session, &turn, CheckpointOff::Failed).await;
            }
        })
    }

    fn record(
        &self,
        session: &str,
        turn: &str,
        cwd: &Path,
        effects: &[FileEffect],
        diffs: &[ToolDiff],
    ) {
        let mut open = lock(&self.0.open);
        let Some(state) = open.get_mut(&(session.to_string(), turn.to_string())) else {
            return;
        };
        state.diff_bytes += diffs
            .iter()
            .map(|d| d.new_text.len() + d.old_text.as_ref().map_or(0, String::len))
            .sum::<usize>();
        if state.diff_bytes > MAX_DIFF_BYTES {
            state.ops.clear();
            return;
        }
        let ops = call_ops(&state.root, cwd, effects, diffs);
        state.ops.extend(ops);
    }

    fn finish(&self, session: String, turn: String) -> AsyncResult<()> {
        let this = self.clone();
        Box::pin(async move {
            let state = lock(&this.0.open).remove(&(session.clone(), turn.clone()));
            let Some(state) = state else {
                // `begin` was cancelled or already gave up.
                this.turn_off(&session, &turn, CheckpointOff::Interrupted)
                    .await;
                return;
            };
            if let Err(e) = this.finish_turn(state, &session, &turn).await {
                tracing::warn!(session, turn, error = %e, "checkpoint not finished");
                this.turn_off(&session, &turn, CheckpointOff::Failed).await;
            }
        })
    }

    fn turns(&self, session: String) -> AsyncResult<Vec<(String, Option<CheckpointOff>)>> {
        let store = self.0.store.clone();
        Box::pin(async move {
            match store.turns_of_session(&session).await {
                Ok(rows) => rows
                    .into_iter()
                    .filter(|row| row.ended_at.is_some() || row.off.is_some())
                    .map(|row| (row.turn_id, row.off))
                    .collect(),
                Err(e) => {
                    tracing::warn!(session, error = %e, "checkpoint turns unreadable");
                    Vec::new()
                }
            }
        })
    }
}

impl CheckpointService {
    async fn turn_off(&self, session: &str, turn: &str, off: CheckpointOff) {
        if let Err(e) = self.0.store.set_off(session, turn, off).await {
            tracing::warn!(session, turn, error = %e, "checkpoint row not updated");
        }
    }

    async fn begin_turn(
        &self,
        scope: CheckpointScope,
        session: &str,
        turn: &str,
    ) -> Result<(), CheckpointError> {
        let root = resolve_root(&scope).await;
        self.0
            .store
            .insert_turn(
                session,
                turn,
                &scope.repo_key,
                &root.to_string_lossy(),
                &now(),
            )
            .await?;
        let before = match self
            .snapshot_root(&scope.repo_key, &root, &scope.excludes)
            .await
        {
            Ok(tree) => tree,
            Err(off) => {
                self.turn_off(session, turn, off).await;
                return Ok(());
            }
        };
        // The ref is what keeps git from collecting the tree.
        let repo = self.repo(&scope.repo_key).await?;
        repo.update_ref(&format!("refs/vst/{session}/{turn}/before"), &before)
            .await?;
        let state = OpenTurn {
            repo_key: scope.repo_key,
            root,
            excludes: scope.excludes,
            before,
            ops: Vec::new(),
            diff_bytes: 0,
        };
        lock(&self.0.open).insert((session.to_string(), turn.to_string()), state);
        Ok(())
    }

    async fn finish_turn(
        &self,
        state: OpenTurn,
        session: &str,
        turn: &str,
    ) -> Result<(), CheckpointError> {
        let after = match self
            .snapshot_root(&state.repo_key, &state.root, &state.excludes)
            .await
        {
            Ok(tree) => tree,
            Err(off) => {
                self.turn_off(session, turn, off).await;
                return Ok(());
            }
        };
        let repo = self.repo(&state.repo_key).await?;
        repo.update_ref(&format!("refs/vst/{session}/{turn}/after"), &after)
            .await?;
        let diff = repo.diff_trees(&state.before, &after).await?;
        // Empty outside a git repository, where nothing is added by name.
        let forced = tracked_ignored(&state.root).await.unwrap_or_default();
        let changes = judge(&repo, &state, diff, &forced).await?;
        self.0
            .store
            .finish_turn(session, turn, &now(), &changes)
            .await?;
        Ok(())
    }
}

/// One tool call as log entries: moves, then edits, then deletes.
fn call_ops(root: &Path, cwd: &Path, effects: &[FileEffect], diffs: &[ToolDiff]) -> Vec<Op> {
    let relative = |path: &str| relative_to(root, cwd, path);
    let (mut ops, mut moves, mut deletes) = (Vec::new(), HashMap::new(), Vec::new());
    for effect in effects {
        let path = relative(&effect.path);
        match &effect.op {
            FileOp::Write => {}
            FileOp::Delete => deletes.extend(path),
            FileOp::Move { from } => match (relative(from), path) {
                (Some(from), Some(to)) => {
                    moves.insert(from.clone(), to.clone());
                    ops.push(Op::Move { from, to });
                }
                // Moved out of the folder. Moved in: content unknown, unexplained.
                (Some(from), None) => deletes.push(from),
                (None, _) => {}
            },
        }
    }
    for diff in diffs {
        let Some(path) = relative(&diff.path) else {
            continue;
        };
        // An edit reported on a moved file's old name belongs to the new one.
        let path = moves.get(&path).cloned().unwrap_or(path);
        if !deletes.contains(&path) {
            let step = Step::Edit {
                old_text: diff.old_text.clone(),
                new_text: diff.new_text.clone(),
                old_start: diff.old_start,
            };
            ops.push(Op::Change { path, step });
        }
    }
    ops.extend(deletes.into_iter().map(|path| Op::Change {
        path,
        step: Step::Delete,
    }));
    ops
}

/// `path` as git names it under the canonical `root`; `None` when outside.
/// Symlinked parents are resolved (the file itself may be gone, or be a link
/// that git stores as such).
fn relative_to(root: &Path, cwd: &Path, path: &str) -> Option<String> {
    let mut full = PathBuf::new();
    for part in cwd.join(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                full.pop();
            }
            other => full.push(other),
        }
    }
    let mut tail: Vec<OsString> = vec![full.file_name()?.to_os_string()];
    let mut parent = full.parent()?;
    let resolved = loop {
        if let Ok(real) = std::fs::canonicalize(parent) {
            break real;
        }
        tail.push(parent.file_name()?.to_os_string());
        parent = parent.parent()?;
    };
    let full = tail.iter().rev().fold(resolved, |dir, name| dir.join(name));
    Some(full.strip_prefix(root).ok()?.to_str()?.to_string())
}

/// Attach to every changed path whether the turn's log explains it.
async fn judge(
    repo: &CheckpointRepo,
    state: &OpenTurn,
    diff: Vec<TreeChange>,
    tracked_ignored: &[u8],
) -> Result<Vec<TurnChange>, CheckpointError> {
    // A changed ignore file can make an old, ignored file look newly created.
    let ignores_changed = diff.iter().any(|c| {
        Path::new(&c.path)
            .file_name()
            .is_some_and(|n| n == ".gitignore")
    });

    // An ignored file is in a snapshot only once the user's repository tracks
    // it. One that shows up this way may have existed all along, so it never
    // counts as the agent's to delete.
    let forced: HashSet<&[u8]> = tracked_ignored.split(|b| *b == 0).collect();

    // What has to be replayed: (change index, entry before, entry after, steps).
    let mut claims = Vec::new();
    let mut unexplained = vec![false; diff.len()];
    for (i, change) in diff.iter().enumerate() {
        let new_to_git = change.before.is_none() && change.old_path.is_none();
        let (origin, steps) = lineage(&state.ops, &change.path);
        let untouched = steps.is_empty() && origin == change.path;
        let appeared = change.before.is_none() || change.old_path.is_some();
        let may_be_old = appeared && forced.contains(change.path.as_bytes());
        if untouched || may_be_old || (ignores_changed && new_to_git) {
            unexplained[i] = true;
            continue;
        }
        let before = repo.entry(&state.before, &origin).await?;
        claims.push((i, before, change.after.clone(), steps));
        // A rename that the log did not make as one move: the old path must
        // be explained as gone too.
        if let Some(old) = change.old_path.as_ref().filter(|old| **old != origin) {
            let (origin, steps) = lineage(&state.ops, old);
            let before = repo.entry(&state.before, &origin).await?;
            claims.push((i, before, None, steps));
        }
    }

    let ids: Vec<&str> = claims
        .iter()
        .flat_map(|(_, before, after, _)| before.iter().chain(after))
        .map(|entry| entry.blob.as_str())
        .collect();
    let blobs = repo.read_blobs(&ids).await?;
    let content = |entry: &Option<FileEntry>| {
        entry.as_ref().map(|e| Content {
            mode: e.mode,
            bytes: blobs.get(&e.blob).cloned().unwrap_or_default(),
        })
    };
    for (i, before, after, steps) in &claims {
        if !explained(content(before).as_ref(), content(after).as_ref(), steps) {
            unexplained[*i] = true;
        }
    }

    Ok(diff
        .into_iter()
        .zip(unexplained)
        .map(|(c, unexplained)| TurnChange {
            path: c.path,
            old_path: c.old_path,
            before: c.before,
            after: c.after,
            explained: !unexplained,
        })
        .collect())
}
