//! Revert verdicts and results, on real turns in temp folders.

mod common;

use common::{setup, write, Setup};
use vst_checkpoints::{Plan, PlannedFile};
use vst_types::artifacts::FileEffect;
use vst_types::{ChangeKind, ToolDiff, Verdict};

const BASE: &str = "one\ntwo\nthree\nfour\nfive\n";

fn edit(path: &str, old: &str, new: &str) -> ToolDiff {
    ToolDiff {
        path: path.into(),
        old_text: Some(old.into()),
        new_text: new.into(),
        old_start: None,
        new_start: None,
    }
}

/// A turn in which the agent replaces `old` with `new` in `f.txt`.
async fn agent_edit(s: &Setup, turn: &str, old: &str, new: &str) {
    s.turn_as(
        turn,
        |work| replace(&work.join("f.txt"), old, new),
        &[],
        &[edit("f.txt", old, new)],
    )
    .await;
}

fn replace(file: &std::path::Path, old: &str, new: &str) {
    let text = std::fs::read_to_string(file).unwrap();
    std::fs::write(file, text.replace(old, new)).unwrap();
}

async fn plan(s: &Setup, turns: &[&str]) -> Plan {
    let turns: Vec<String> = turns.iter().map(|t| t.to_string()).collect();
    s.service.plan_revert("s", &turns).await.unwrap()
}

/// The text the plan would write to `path`.
async fn result(s: &Setup, file: &PlannedFile, path: &str) -> Option<String> {
    let write = file.writes.iter().find(|w| w.path == path).unwrap();
    let repo = s.repo().await;
    let bytes = repo.read_blob(&write.to.as_ref()?.blob).await.unwrap();
    Some(String::from_utf8(bytes).unwrap())
}

/// The plan's only row, with the text it would write there.
async fn only(s: &Setup, turns: &[&str]) -> (PlannedFile, Option<String>) {
    let mut files = plan(s, turns).await.files;
    assert_eq!(files.len(), 1, "{files:?}");
    let file = files.remove(0);
    let text = result(s, &file, &file.path).await;
    (file, text)
}

#[tokio::test]
async fn only_the_agent_changed_it() {
    let s = setup();
    write(&s.work(), "f.txt", BASE);
    agent_edit(&s, "t1", "two", "TWO").await;

    let (file, text) = only(&s, &["t1"]).await;

    assert_eq!(file.verdict, Verdict::Clean);
    assert_eq!(file.change, ChangeKind::Modified);
    assert_eq!((file.additions, file.deletions), (1, 1));
    assert_eq!(text.as_deref(), Some(BASE));
}

#[tokio::test]
async fn created_and_deleted_files_go_and_come_back() {
    let s = setup();
    write(&s.work(), "old.txt", "old\n");
    let new = s.work().join("new.txt").display().to_string();
    let old = s.work().join("old.txt").display().to_string();
    s.turn_as(
        "t1",
        |work| {
            write(work, "new.txt", "new\n");
            std::fs::remove_file(work.join("old.txt")).unwrap();
        },
        &[FileEffect::write(&new), FileEffect::delete(&old)],
        &[ToolDiff {
            old_text: None,
            ..edit(&new, "", "new\n")
        }],
    )
    .await;

    let files = plan(&s, &["t1"]).await.files;

    let rows: Vec<_> = files.iter().map(|f| (f.change, f.verdict)).collect();
    assert_eq!(
        rows,
        [
            (ChangeKind::Created, Verdict::Clean),
            (ChangeKind::Deleted, Verdict::Clean)
        ]
    );
    assert_eq!(result(&s, &files[0], "new.txt").await, None);
    assert_eq!(
        result(&s, &files[1], "old.txt").await.as_deref(),
        Some("old\n")
    );

    // The agent deleted it; someone has since used the path.
    write(&s.work(), "old.txt", "mine\n");
    let files = plan(&s, &["t1"]).await.files;
    assert_eq!(files[1].verdict, Verdict::Conflict);
}

#[tokio::test]
async fn an_edit_after_the_turn_is_kept_or_is_a_conflict() {
    let s = setup();
    write(&s.work(), "f.txt", BASE);
    agent_edit(&s, "t1", "five", "FIVE").await;
    replace(&s.work().join("f.txt"), "one", "ONE");

    let (file, text) = only(&s, &["t1"]).await;
    assert_eq!(file.verdict, Verdict::KeepsOthers);
    assert_eq!(text.unwrap(), BASE.replace("one", "ONE"));

    replace(&s.work().join("f.txt"), "FIVE", "mine");
    let (file, text) = only(&s, &["t1"]).await;
    assert_eq!(file.verdict, Verdict::Conflict);
    assert_eq!(text.as_deref(), Some(BASE));
}

#[tokio::test]
async fn crlf_binary_and_created_then_edited_files_are_conflicts() {
    let s = setup();
    write(&s.work(), "f.txt", BASE);
    write(&s.work(), "bin", b"a\0b");
    s.turn_as(
        "t1",
        |work| {
            replace(&work.join("f.txt"), "two", "TWO");
            write(work, "bin", b"a\0c");
            write(work, "new.txt", "new\n");
        },
        &[],
        &[],
    )
    .await;
    replace(&s.work().join("f.txt"), "\n", "\r\n");
    write(&s.work(), "bin", b"a\0d");
    write(&s.work(), "new.txt", "edited\n");

    let files = plan(&s, &["t1"]).await.files;

    let rows: Vec<_> = files
        .iter()
        .map(|f| (f.path.as_str(), f.verdict, f.binary))
        .collect();
    assert_eq!(
        rows,
        [
            ("bin", Verdict::Conflict, true),
            ("f.txt", Verdict::Conflict, false),
            ("new.txt", Verdict::Conflict, false),
        ]
    );
}

#[tokio::test]
async fn a_renamed_file_is_one_row_that_writes_both_names() {
    let s = setup();
    write(&s.work(), "a.txt", BASE);
    s.turn_as(
        "t1",
        |work| std::fs::rename(work.join("a.txt"), work.join("b.txt")).unwrap(),
        &[FileEffect::moved("a.txt", "b.txt")],
        &[],
    )
    .await;
    s.turn_as(
        "t2",
        |work| replace(&work.join("b.txt"), "two", "TWO"),
        &[],
        &[edit("b.txt", "two", "TWO")],
    )
    .await;

    let files = plan(&s, &["t1", "t2"]).await.files;

    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path, "b.txt");
    assert_eq!(files[0].old_path.as_deref(), Some("a.txt"));
    assert_eq!(files[0].change, ChangeKind::Renamed);
    assert_eq!(files[0].verdict, Verdict::Clean);
    assert_eq!(result(&s, &files[0], "b.txt").await, None);
    assert_eq!(result(&s, &files[0], "a.txt").await.as_deref(), Some(BASE));
}

#[tokio::test]
async fn an_edit_between_two_turns_survives() {
    let s = setup();
    write(&s.work(), "f.txt", BASE);
    agent_edit(&s, "t1", "two", "TWO").await;
    replace(&s.work().join("f.txt"), "five", "mine");
    agent_edit(&s, "t2", "three", "THREE").await;

    // The disk is exactly what the newest turn left.
    let (file, text) = only(&s, &["t1", "t2"]).await;

    assert_eq!(file.verdict, Verdict::KeepsOthers);
    assert_eq!(text.unwrap(), BASE.replace("five", "mine"));
}

#[tokio::test]
async fn an_edit_between_turns_on_the_same_line_is_a_conflict() {
    let s = setup();
    write(&s.work(), "f.txt", BASE);
    agent_edit(&s, "t1", "two", "TWO").await;
    replace(&s.work().join("f.txt"), "TWO", "mine");
    agent_edit(&s, "t2", "mine", "again").await;

    let (file, text) = only(&s, &["t1", "t2"]).await;

    assert_eq!(file.verdict, Verdict::Conflict);
    assert_eq!(text.as_deref(), Some(BASE));
}

#[tokio::test]
async fn an_edit_during_the_turn_is_unknown_and_others_files_are_not_listed() {
    let s = setup();
    write(&s.work(), "f.txt", BASE);
    write(&s.work(), "mine.txt", "a\n");
    s.turn_as(
        "t1",
        |work| {
            replace(&work.join("f.txt"), "five", "FIVE");
            replace(&work.join("f.txt"), "one", "mine");
        },
        &[],
        &[edit("f.txt", "five", "FIVE")],
    )
    .await;
    write(&s.work(), "mine.txt", "b\n");

    let (file, _) = only(&s, &["t1"]).await;

    assert_eq!(file.path, "f.txt");
    assert_eq!(file.verdict, Verdict::Unknown);
}

#[tokio::test]
async fn the_diff_goes_from_the_disk_to_the_result() {
    let s = setup();
    write(&s.work(), "f.txt", "a\n");
    agent_edit(&s, "t1", "a", "b").await;

    let diff = s
        .service
        .diff("s", &["t1".into()], "f.txt")
        .await
        .unwrap()
        .unwrap();

    assert_eq!(diff.old_text.as_deref(), Some("b\n"));
    assert_eq!(diff.new_text.as_deref(), Some("a\n"));
}
