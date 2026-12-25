//! "What would Revert change?" Reads the turn rows and the disk, writes nothing
//! to the user's folder.
//!
//! Each file is walked from what is on disk **now** back through the turns that
//! changed it, newest first. At each turn:
//! - the content is what the turn left → take what the turn started from;
//! - someone edited it since → merge the turn's change out, keeping their edit;
//! - that is not possible → a conflict: stop comparing and aim for the content
//!   before the oldest turn (only written if the user ticks the file).
//!
//! Comparing with every turn's result, not just the newest, is what saves an
//! edit made between two turns. Files joined by a rename form one row, which is
//! reverted as a whole.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use vst_store::checkpoints::{FileWrite, TurnRow};
use vst_types::{ChangeKind, DiffOmitted, FileEntry, TurnChange, Verdict};

use crate::disk::{self, Disk, EXECUTABLE, PLAIN};
use crate::repo::CheckpointRepo;
use crate::{CheckpointError, CheckpointService};

/// Larger files have no diff in the dialog.
const MAX_DIFF_BYTES: usize = 512 * 1024;

/// What a Revert or Undo would do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub repo_key: String,
    pub root: PathBuf,
    /// One per file whose result differs from the disk, sorted by path.
    pub files: Vec<PlannedFile>,
}

/// One row of the dialog.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedFile {
    /// Root-relative, where the agent left it.
    pub path: String,
    /// Where it was before the agent renamed it.
    pub old_path: Option<String>,
    pub change: ChangeKind,
    pub verdict: Verdict,
    /// Lines the agent added and removed.
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
    /// From the disk as planned to the result.
    pub writes: Vec<FileWrite>,
}

/// One file now (`old_text`) and after applying its row (`new_text`).
#[derive(Clone, Default, PartialEq, Eq)]
pub struct FileDiff {
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    pub omitted: Option<DiffOmitted>,
}

// File bodies are never logged.
impl std::fmt::Debug for FileDiff {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileDiff")
            .field("omitted", &self.omitted)
            .finish_non_exhaustive()
    }
}

/// A row before its counts: the agent's change from `before` to `after`.
struct Row {
    file: PlannedFile,
    before: Option<FileEntry>,
    after: Option<FileEntry>,
}

/// A file being walked back, possibly through several names.
struct Chain {
    path: String,
    oldest_path: String,
    verdict: Verdict,
    before: Option<FileEntry>,
    after: Option<FileEntry>,
}

/// One path during the walk: on disk now, and as walked back so far.
struct State {
    disk: Disk,
    current: Option<FileEntry>,
    chain: usize,
}

struct Walk<'a> {
    repo: &'a CheckpointRepo,
    disk: HashMap<String, Disk>,
    chains: Vec<Chain>,
    paths: HashMap<String, State>,
}

impl Walk<'_> {
    /// The chain of `path`, starting one at what is on disk.
    fn chain_of(&mut self, path: &str, change: &TurnChange) -> usize {
        if let Some(state) = self.paths.get(path) {
            return state.chain;
        }
        self.chains.push(Chain {
            path: path.to_string(),
            oldest_path: path.to_string(),
            verdict: Verdict::Clean,
            before: change.before.clone(),
            after: change.after.clone(),
        });
        let chain = self.chains.len() - 1;
        self.track(path, chain);
        chain
    }

    fn track(&mut self, path: &str, chain: usize) {
        let disk = self.disk.get(path).cloned().unwrap_or(Disk::Blocked);
        let current = match &disk {
            Disk::File(entry) => Some(entry.clone()),
            _ => None,
        };
        let state = State {
            disk,
            current,
            chain,
        };
        self.paths.insert(path.to_string(), state);
    }

    fn current(&self, path: &str) -> Option<FileEntry> {
        self.paths.get(path).and_then(|s| s.current.clone())
    }

    fn set_current(&mut self, path: &str, entry: Option<FileEntry>) {
        if let Some(state) = self.paths.get_mut(path) {
            state.current = entry;
        }
    }

    /// Take one turn's change to one path out again.
    async fn undo_change(&mut self, change: &TurnChange) -> Result<(), CheckpointError> {
        let path = change.path.as_str();
        let chain = self.chain_of(path, change);
        let origin = change.old_path.as_deref().filter(|old| *old != path);
        let mut verdict = self.chains[chain].verdict;
        if !change.explained {
            verdict = verdict.max(Verdict::Unknown);
        }

        if let Some(old) = origin {
            match self.paths.get(old).map(|s| s.chain) {
                Some(other) if other != chain => {
                    verdict = verdict.max(self.chains[other].verdict);
                    for state in self.paths.values_mut() {
                        if state.chain == other {
                            state.chain = chain;
                        }
                    }
                }
                Some(_) => {}
                None => self.track(old, chain),
            }
            // Someone else has put a file where this one has to go back to.
            if self.current(old).is_some() {
                verdict = Verdict::Conflict;
            }
        }

        let current = self.current(path);
        let result = if verdict == Verdict::Conflict {
            change.before.clone()
        } else if current == change.after || current == change.before {
            change.before.clone()
        } else {
            match reverse_merge(self.repo, &current, &change.after, &change.before).await? {
                Some(merged) => {
                    verdict = verdict.max(Verdict::KeepsOthers);
                    Some(merged)
                }
                None => {
                    verdict = Verdict::Conflict;
                    change.before.clone()
                }
            }
        };
        match origin {
            Some(old) => {
                self.set_current(path, None);
                self.set_current(old, result);
                self.chains[chain].oldest_path = old.to_string();
            }
            None => self.set_current(path, result),
        }
        self.chains[chain].verdict = verdict;
        self.chains[chain].before = change.before.clone();
        Ok(())
    }

    /// The chains whose result differs from the disk.
    fn rows(self) -> Vec<Row> {
        let mut rows = Vec::new();
        for (index, chain) in self.chains.into_iter().enumerate() {
            let mut members: Vec<(&String, &State)> = self
                .paths
                .iter()
                .filter(|(_, state)| state.chain == index)
                .collect();
            members.sort_by_key(|(path, _)| *path);
            if members.iter().any(|(_, s)| s.disk == Disk::Blocked) {
                continue;
            }
            let writes: Vec<FileWrite> = members
                .into_iter()
                .filter(|(_, state)| !state.disk.is(&state.current))
                .map(|(path, state)| FileWrite {
                    path: path.clone(),
                    from: match &state.disk {
                        Disk::File(entry) => Some(entry.clone()),
                        _ => None,
                    },
                    to: state.current.clone(),
                })
                .collect();
            if writes.is_empty() {
                continue;
            }
            let renamed = chain.oldest_path != chain.path;
            let change = match (&chain.before, &chain.after) {
                (None, _) => ChangeKind::Created,
                (_, None) => ChangeKind::Deleted,
                _ if renamed => ChangeKind::Renamed,
                _ => ChangeKind::Modified,
            };
            rows.push(Row {
                file: PlannedFile {
                    old_path: (change == ChangeKind::Renamed).then_some(chain.oldest_path),
                    path: chain.path,
                    change,
                    verdict: chain.verdict,
                    additions: 0,
                    deletions: 0,
                    binary: false,
                    writes,
                },
                before: chain.before,
                after: chain.after,
            });
        }
        rows
    }
}

/// `current` with the change from `before` to `after` taken out; `None` when
/// that cannot be done without losing someone's edit.
async fn reverse_merge(
    repo: &CheckpointRepo,
    current: &Option<FileEntry>,
    after: &Option<FileEntry>,
    before: &Option<FileEntry>,
) -> Result<Option<FileEntry>, CheckpointError> {
    let (Some(current), Some(after), Some(before)) = (current, after, before) else {
        return Ok(None);
    };
    let regular = current.mode == PLAIN || current.mode == EXECUTABLE;
    if !regular || current.mode != after.mode {
        return Ok(None);
    }
    let ids = [&current.blob, &after.blob, &before.blob].map(String::as_str);
    let blobs = repo.read_blobs(&ids).await?;
    let [ours, base, theirs] = ids.map(|id| blobs.get(id).map(Vec::as_slice).unwrap_or_default());
    let is_binary = [ours, base, theirs].iter().any(|b| b.contains(&0));
    if is_binary || has_crlf(ours) != has_crlf(base) {
        return Ok(None);
    }
    let Some(merged) = repo.merge_file(ours, base, theirs).await? else {
        return Ok(None);
    };
    Ok(Some(FileEntry {
        mode: before.mode,
        blob: repo.write_blob(&merged).await?,
    }))
}

fn has_crlf(bytes: &[u8]) -> bool {
    bytes.windows(2).any(|pair| pair == b"\r\n")
}

/// Fill in the line counts, with one git comparison for all rows.
async fn counted(
    repo: &CheckpointRepo,
    mut rows: Vec<Row>,
) -> Result<Vec<PlannedFile>, CheckpointError> {
    rows.sort_by(|a, b| a.file.path.cmp(&b.file.path));
    let side = |pick: fn(&Row) -> &Option<FileEntry>| {
        rows.iter()
            .enumerate()
            .filter_map(|(i, row)| Some((i.to_string(), pick(row).as_ref()?.blob.as_str())))
            .collect::<Vec<_>>()
    };
    let before = repo.flat_tree(&side(|row| &row.before)).await?;
    let after = repo.flat_tree(&side(|row| &row.after)).await?;
    let counts = repo.numstat(&before, &after).await?;
    Ok(rows
        .into_iter()
        .enumerate()
        .map(|(i, row)| {
            let mut file = row.file;
            match counts.get(&i.to_string()) {
                Some(Some((added, removed))) => {
                    (file.additions, file.deletions) = (*added, *removed);
                }
                Some(None) => file.binary = true,
                None => {}
            }
            file
        })
        .collect())
}

impl CheckpointService {
    /// What reverting `turn_ids` would change. Turns without a checkpoint are
    /// passed over.
    pub async fn plan_revert(
        &self,
        session: &str,
        turn_ids: &[String],
    ) -> Result<Plan, CheckpointError> {
        let wanted: HashSet<&str> = turn_ids.iter().map(String::as_str).collect();
        // Newest first.
        let turns: Vec<TurnRow> = self
            .0
            .store
            .turns_of_session(session)
            .await?
            .into_iter()
            .filter(|t| wanted.contains(t.turn_id.as_str()))
            .filter(|t| t.ended_at.is_some() && t.off.is_none())
            .collect();
        let Some(newest) = turns.first() else {
            return Err(CheckpointError::NoCheckpoint);
        };
        if turns.iter().any(|t| t.root != newest.root) {
            return Err(CheckpointError::RootChanged);
        }
        let repo = self.repo(&newest.repo_key).await?;
        let root = PathBuf::from(&newest.root);
        let changes = || turns.iter().flat_map(|t| &t.changes);
        let paths: BTreeSet<String> = changes()
            .flat_map(|c| [Some(&c.path), c.old_path.as_ref()])
            .flatten()
            .cloned()
            .collect();
        let mut walk = Walk {
            repo: &repo,
            disk: disk::read(&repo, &root, paths).await?,
            chains: Vec::new(),
            paths: HashMap::new(),
        };
        for change in changes() {
            walk.undo_change(change).await?;
        }
        let files = counted(&repo, walk.rows()).await?;
        Ok(Plan {
            repo_key: newest.repo_key.clone(),
            root,
            files,
        })
    }

    /// What undoing a revert that wrote `written` would change. A file edited
    /// since is `Edited`.
    pub async fn plan_undo(
        &self,
        repo_key: &str,
        root: &Path,
        written: &[FileWrite],
    ) -> Result<Plan, CheckpointError> {
        let repo = self.repo(repo_key).await?;
        let paths = written.iter().map(|w| w.path.clone()).collect();
        let now = disk::read(&repo, root, paths).await?;
        let rows = written
            .iter()
            .filter_map(|write| {
                let disk = now.get(&write.path)?;
                if *disk == Disk::Blocked || disk.is(&write.from) {
                    return None;
                }
                let verdict = if disk.is(&write.to) {
                    Verdict::Clean
                } else {
                    Verdict::Edited
                };
                let current = match disk {
                    Disk::File(entry) => Some(entry.clone()),
                    _ => None,
                };
                // Revert wrote `to` over `from`, so the agent had gone the other way.
                let change = match (&write.to, &write.from) {
                    (None, _) => ChangeKind::Created,
                    (_, None) => ChangeKind::Deleted,
                    _ => ChangeKind::Modified,
                };
                Some(Row {
                    file: PlannedFile {
                        path: write.path.clone(),
                        old_path: None,
                        change,
                        verdict,
                        additions: 0,
                        deletions: 0,
                        binary: false,
                        writes: vec![FileWrite {
                            path: write.path.clone(),
                            from: current,
                            to: write.from.clone(),
                        }],
                    },
                    before: write.to.clone(),
                    after: write.from.clone(),
                })
            })
            .collect();
        Ok(Plan {
            repo_key: repo_key.to_string(),
            root: root.to_path_buf(),
            files: counted(&repo, rows).await?,
        })
    }

    /// The diff of one row of a revert; `None` when the plan has no such row.
    pub async fn diff(
        &self,
        session: &str,
        turn_ids: &[String],
        path: &str,
    ) -> Result<Option<FileDiff>, CheckpointError> {
        let plan = self.plan_revert(session, turn_ids).await?;
        self.plan_diff(&plan, path).await
    }

    /// The diff of one row of any plan.
    pub async fn plan_diff(
        &self,
        plan: &Plan,
        path: &str,
    ) -> Result<Option<FileDiff>, CheckpointError> {
        let Some(file) = plan.files.iter().find(|f| f.path == path) else {
            return Ok(None);
        };
        let write_at = |path: &str| file.writes.iter().find(|w| w.path == path);
        let old = write_at(&file.path).and_then(|w| w.from.as_ref());
        let target = file.old_path.as_deref().unwrap_or(&file.path);
        let new = write_at(target).and_then(|w| w.to.as_ref());
        let repo = self.repo(&plan.repo_key).await?;
        let ids: Vec<&str> = old.iter().chain(&new).map(|e| e.blob.as_str()).collect();
        let blobs = repo.read_blobs(&ids).await?;
        let omitted = if blobs.values().any(|b| b.len() > MAX_DIFF_BYTES) {
            Some(DiffOmitted::TooLarge)
        } else if blobs
            .values()
            .any(|b| b.contains(&0) || std::str::from_utf8(b).is_err())
        {
            Some(DiffOmitted::Binary)
        } else {
            None
        };
        if omitted.is_some() {
            return Ok(Some(FileDiff {
                omitted,
                ..FileDiff::default()
            }));
        }
        let text = |entry: Option<&FileEntry>| {
            let bytes = blobs.get(&entry?.blob)?;
            Some(String::from_utf8_lossy(bytes).into_owned())
        };
        Ok(Some(FileDiff {
            old_text: text(old),
            new_text: text(new),
            omitted: None,
        }))
    }
}
