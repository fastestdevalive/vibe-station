//! Real temp folders, git repositories and turns, shared by the tests.

#![allow(dead_code, reason = "each test binary uses a part of it")]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use vst_checkpoints::{CheckpointRepo, CheckpointService, Limits};
use vst_store::StoreHandle;
use vst_types::artifacts::FileEffect;
use vst_types::{CheckpointScope, ToolDiff, TreeId, TurnChange, TurnCheckpoints};

pub struct Setup {
    pub tmp: tempfile::TempDir,
    pub store: StoreHandle,
    pub service: CheckpointService,
}

pub fn setup_with(limits: Limits) -> Setup {
    let tmp = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(tmp.path().join("t.db")).unwrap();
    let service = CheckpointService::with_limits(store.clone(), &tmp.path().join("vst"), limits);
    std::fs::create_dir(tmp.path().join("work")).unwrap();
    Setup {
        tmp,
        store,
        service,
    }
}

pub fn setup() -> Setup {
    setup_with(Limits::default())
}

impl Setup {
    pub fn work(&self) -> PathBuf {
        self.tmp.path().join("work")
    }

    pub fn scope(&self, root: &Path) -> CheckpointScope {
        CheckpointScope {
            repo_key: "project-p".into(),
            root: root.to_path_buf(),
            cwd: root.to_path_buf(),
            excludes: Vec::new(),
        }
    }

    pub async fn repo(&self) -> CheckpointRepo {
        CheckpointRepo::open(self.service.repo_dir("project-p"))
            .await
            .unwrap()
    }

    pub async fn snapshot(&self, root: &Path) -> TreeId {
        self.service.snapshot(&self.scope(root)).await.unwrap()
    }

    pub async fn file(&self, tree: &TreeId, path: &str) -> Vec<u8> {
        let repo = self.repo().await;
        let entry = repo.entry(tree, path).await.unwrap().unwrap();
        repo.read_blob(&entry.blob).await.unwrap()
    }

    /// Run `edit` as one agent turn that reports `effects` and `diffs`.
    pub async fn turn(
        &self,
        edit: impl FnOnce(&Path),
        effects: &[FileEffect],
        diffs: &[ToolDiff],
    ) -> Vec<TurnChange> {
        self.turn_as("t", edit, effects, diffs).await
    }

    pub async fn turn_as(
        &self,
        turn: &str,
        edit: impl FnOnce(&Path),
        effects: &[FileEffect],
        diffs: &[ToolDiff],
    ) -> Vec<TurnChange> {
        let root = self.work();
        self.service
            .begin(self.scope(&root), "s".into(), turn.into())
            .await;
        edit(&root);
        self.service.record("s", turn, &root, effects, diffs);
        self.service.finish("s".into(), turn.into()).await;
        let row = self.store.turns_of_session("s").await.unwrap().remove(0);
        assert_eq!(row.off, None);
        row.changes
    }
}

pub fn write(root: &Path, path: &str, bytes: impl AsRef<[u8]>) {
    let file = root.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, bytes).unwrap();
}

pub fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .status()
        .unwrap();
    assert!(status.success(), "git {args:?}");
}

/// Every file under `dir` with its bytes.
pub fn all_files(dir: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            all_files(&path, out);
        } else {
            out.insert(path.clone(), std::fs::read(path).unwrap());
        }
    }
}
