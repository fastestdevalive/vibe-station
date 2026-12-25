//! Snapshots and turns on real temp folders and git repositories.

mod common;

use std::collections::BTreeMap;

use common::{all_files, git, setup, setup_with, write};
use vst_checkpoints::Limits;
use vst_types::artifacts::FileEffect;
use vst_types::{CheckpointOff, ToolDiff};

#[tokio::test]
async fn trees_differ_by_edit_create_and_delete_but_not_ignored() {
    let s = setup();
    let work = s.work();
    write(&work, ".gitignore", "ignored.log\n");
    write(&work, "edit.txt", "one\n");
    write(&work, "delete.txt", "bye\n");
    write(&work, "ignored.log", "a\n");
    let before = s.snapshot(&work).await;

    write(&work, "edit.txt", "two\n");
    write(&work, "new.txt", "hi\n");
    std::fs::remove_file(work.join("delete.txt")).unwrap();
    write(&work, "ignored.log", "b\n");
    let after = s.snapshot(&work).await;

    let diff = s.repo().await.diff_trees(&before, &after).await.unwrap();
    let mut paths: Vec<&str> = diff.iter().map(|c| c.path.as_str()).collect();
    paths.sort_unstable();
    assert_eq!(paths, ["delete.txt", "edit.txt", "new.txt"]);
}

#[tokio::test]
async fn the_users_git_dir_is_not_touched() {
    let s = setup();
    let work = s.work();
    git(&work, &["init", "--quiet"]);
    write(&work, "a.txt", "one\n");
    git(&work, &["add", "-A"]);
    git(&work, &["commit", "--quiet", "-m", "first"]);
    write(&work, "a.txt", "two\n");
    write(&work, "untracked.txt", "x\n");

    let mut before = BTreeMap::new();
    all_files(&work.join(".git"), &mut before);
    s.snapshot(&work).await;
    s.snapshot(&work).await;
    let mut after = BTreeMap::new();
    all_files(&work.join(".git"), &mut after);

    assert_eq!(before, after);
}

#[tokio::test]
async fn linked_worktree_lfs_and_crlf_files_are_kept_as_raw_bytes() {
    let s = setup();
    let main = s.tmp.path().join("main");
    std::fs::create_dir(&main).unwrap();
    git(&main, &["init", "--quiet"]);
    write(
        &main,
        ".gitattributes",
        "*.bin filter=lfs -text\n*.txt text eol=lf\n",
    );
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "--quiet", "-m", "first"]);
    let linked = s.tmp.path().join("linked");
    git(
        &main,
        &["worktree", "add", "--quiet", linked.to_str().unwrap()],
    );
    assert!(linked.join(".git").is_file());

    write(&linked, "big.bin", b"\0\x01payload\r\n");
    write(&linked, "crlf.txt", "a\r\nb\r\n");
    let tree = s.snapshot(&linked).await;

    assert_eq!(s.file(&tree, "big.bin").await, b"\0\x01payload\r\n");
    assert_eq!(s.file(&tree, "crlf.txt").await, b"a\r\nb\r\n");
}

#[tokio::test]
async fn a_plain_folder_over_the_limit_is_refused() {
    let s = setup_with(Limits {
        max_plain_files: 2,
        ..Limits::default()
    });
    let work = s.work();
    for name in ["a", "b", "c"] {
        write(&work, name, "x");
    }

    let result = s.service.snapshot(&s.scope(&work)).await;

    assert_eq!(result, Err(CheckpointOff::FolderTooLarge));
}

#[tokio::test]
async fn a_tool_edit_is_explained_and_a_hand_edit_is_not() {
    let s = setup();
    write(&s.work(), "agent.txt", "one\n");
    write(&s.work(), "mine.txt", "one\n");
    let file = s.work().join("agent.txt").display().to_string();

    let changes = s
        .turn(
            |work| {
                write(work, "agent.txt", "two\n");
                write(work, "mine.txt", "two\n");
            },
            &[FileEffect::write(&file)],
            &[ToolDiff {
                path: file.clone(),
                old_text: Some("one".into()),
                new_text: "two".into(),
                old_start: Some(1),
                new_start: Some(1),
            }],
        )
        .await;

    let explained: Vec<(&str, bool)> = changes
        .iter()
        .map(|c| (c.path.as_str(), c.explained))
        .collect();
    assert_eq!(explained, [("agent.txt", true), ("mine.txt", false)]);
}

#[tokio::test]
async fn skipped_and_unignored_files_are_never_an_explained_create() {
    let s = setup_with(Limits {
        max_file_bytes: 1024,
        ..Limits::default()
    });
    write(&s.work(), ".gitignore", "secret.txt\n");
    write(&s.work(), "secret.txt", "old\n");
    write(&s.work(), "big.txt", "x".repeat(4096));
    let write_all = |path: &str, text: &str| ToolDiff {
        path: path.into(),
        old_text: None,
        new_text: text.into(),
        old_start: None,
        new_start: None,
    };

    let changes = s
        .turn(
            |work| {
                write(work, "big.txt", "small\n");
                write(work, ".gitignore", "");
            },
            &[],
            &[
                write_all("big.txt", "small\n"),
                write_all("secret.txt", "old\n"),
            ],
        )
        .await;

    // The shrunk file stays skipped; the un-ignored one is listed, unexplained.
    assert!(changes.iter().all(|c| c.path != "big.txt"));
    let secret = changes.iter().find(|c| c.path == "secret.txt").unwrap();
    assert!(!secret.explained);
}

#[tokio::test]
async fn an_ignored_file_the_user_tracks_is_snapshotted() {
    let s = setup();
    let work = s.work();
    git(&work, &["init", "-q"]);
    write(&work, ".gitignore", "*.env\n");
    write(&work, "kept.env", "old\n");
    git(&work, &["add", "-f", ".gitignore", "kept.env"]);

    let changes = s
        .turn(|work| write(work, "kept.env", "new\n"), &[], &[])
        .await;

    let paths: Vec<&str> = changes.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(paths, ["kept.env"]);
}

#[tokio::test]
async fn an_old_ignored_file_force_added_in_a_turn_is_not_an_explained_create() {
    let s = setup();
    let work = s.work();
    git(&work, &["init", "-q"]);
    write(&work, ".gitignore", "*.env\n");
    git(&work, &["add", ".gitignore"]);
    write(&work, "mine.env", "old\n");

    let changes = s
        .turn(
            |work| {
                write(work, "mine.env", "new\n");
                git(work, &["add", "-f", "mine.env"]);
            },
            &[],
            &[ToolDiff {
                path: "mine.env".into(),
                old_text: None,
                new_text: "new\n".into(),
                old_start: None,
                new_start: None,
            }],
        )
        .await;

    // Explained would tick it, and Revert would delete a file the user had.
    assert_eq!(changes.len(), 1);
    assert!(!changes[0].explained);
}
