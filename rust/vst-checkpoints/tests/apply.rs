//! Writing, putting back and releasing, on real temp folders.

mod common;

use std::os::unix::fs::PermissionsExt;

use common::{setup, write, Setup};
use vst_checkpoints::{CheckpointError, FileWrite, Plan};
use vst_types::Verdict;

/// One turn that edits `a` (made executable before), creates `new` and deletes
/// `old`; returns the plan and its prepared writes.
async fn turn_and_prepare(s: &Setup) -> (Plan, Vec<FileWrite>) {
    let work = s.work();
    write(&work, "a", "before\n");
    write(&work, "old", "old\n");
    std::fs::set_permissions(work.join("a"), std::fs::Permissions::from_mode(0o750)).unwrap();
    s.turn(
        |work| {
            write(work, "a", "after\n");
            write(work, "new", "new\n");
            std::fs::remove_file(work.join("old")).unwrap();
        },
        &[],
        &[],
    )
    .await;
    let plan = s.service.plan_revert("s", &["t".into()]).await.unwrap();
    let writes = s
        .service
        .prepare("s", &plan.repo_key, "r1", &plan.files)
        .await
        .unwrap();
    (plan, writes)
}

fn read(s: &Setup, path: &str) -> Option<String> {
    std::fs::read_to_string(s.work().join(path)).ok()
}

fn state(s: &Setup) -> [Option<String>; 3] {
    ["a", "new", "old"].map(|path| read(s, path))
}

fn reverted() -> [Option<String>; 3] {
    [Some("before\n".into()), None, Some("old\n".into())]
}

fn as_the_agent_left_it() -> [Option<String>; 3] {
    [Some("after\n".into()), Some("new\n".into()), None]
}

#[tokio::test]
async fn write_reverts_and_keeps_the_mode_then_undo_returns() {
    let s = setup();
    let (plan, writes) = turn_and_prepare(&s).await;

    s.service
        .write(&plan.repo_key, &plan.root, &writes)
        .await
        .unwrap();

    assert_eq!(state(&s), reverted());
    let mode = std::fs::metadata(s.work().join("a"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o750);

    write(&s.work(), "old", "edited since\n");
    let undo = s
        .service
        .plan_undo(&plan.repo_key, &plan.root, &writes)
        .await
        .unwrap();
    let verdicts: Vec<_> = undo
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.verdict))
        .collect();
    assert_eq!(
        verdicts,
        [
            ("a", Verdict::Clean),
            ("new", Verdict::Clean),
            ("old", Verdict::Edited)
        ]
    );
}

#[tokio::test]
async fn a_file_changed_after_planning_stops_every_write() {
    let s = setup();
    let (plan, writes) = turn_and_prepare(&s).await;
    write(&s.work(), "new", "mine\n");

    let result = s.service.write(&plan.repo_key, &plan.root, &writes).await;

    assert!(matches!(result, Err(CheckpointError::PlanChanged)));
    assert_eq!(
        state(&s),
        [Some("after\n".into()), Some("mine\n".into()), None]
    );
    assert_eq!(std::fs::read_dir(s.work()).unwrap().count(), 2);
}

#[tokio::test]
async fn put_back_restores_half_done_writes_and_keeps_later_edits() {
    let s = setup();
    let (plan, writes) = turn_and_prepare(&s).await;
    let put_back = || s.service.put_back(&plan.repo_key, &plan.root, &writes);
    // "a" and "new" were written, "old" not yet: the daemon died here.
    s.service
        .write(&plan.repo_key, &plan.root, &writes[..2])
        .await
        .unwrap();

    put_back().await.unwrap();
    assert_eq!(state(&s), as_the_agent_left_it());
    put_back().await.unwrap();
    assert_eq!(state(&s), as_the_agent_left_it());

    s.service
        .write(&plan.repo_key, &plan.root, &writes)
        .await
        .unwrap();
    write(&s.work(), "a", "typed after the crash\n");
    put_back().await.unwrap();

    assert_eq!(read(&s, "a").as_deref(), Some("typed after the crash\n"));
    assert_eq!(read(&s, "new").as_deref(), Some("new\n"));
    assert_eq!(read(&s, "old"), None);
}

#[tokio::test]
async fn a_path_through_a_symlink_that_leaves_the_folder_is_refused() {
    let s = setup();
    let (plan, writes) = turn_and_prepare(&s).await;
    let outside = s.tmp.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, s.work().join("link")).unwrap();
    let escape = FileWrite {
        path: "link/x".into(),
        from: None,
        to: writes[0].to.clone(),
    };

    let result = s.service.write(&plan.repo_key, &plan.root, &[escape]).await;

    assert!(matches!(result, Err(CheckpointError::OutsideRoot)));
    assert!(!outside.join("x").exists());
}

#[tokio::test]
async fn releasing_a_session_frees_its_pins_and_snapshots_still_work() {
    let s = setup();
    let (plan, _) = turn_and_prepare(&s).await;

    s.service.release_session("s").await.unwrap();

    let repo = s.repo().await;
    let refs = repo.git(&["for-each-ref", "refs/vst/"]).await.unwrap();
    assert!(refs.is_empty());
    assert!(s.store.turns_of_session("s").await.unwrap().is_empty());
    // What the root's index still names must survive a collection.
    repo.git(&["gc", "--quiet", "--prune=now"]).await.unwrap();
    s.snapshot(&plan.root).await;
    s.service.gc_if_due().await;
}

#[tokio::test]
async fn an_unfinished_merge_makes_the_repo_busy() {
    let s = setup();
    common::git(&s.work(), &["init", "-q"]);
    assert!(!s.service.repo_busy(&s.work()).await);

    write(&s.work(), ".git/MERGE_HEAD", "x");

    assert!(s.service.repo_busy(&s.work()).await);
}
