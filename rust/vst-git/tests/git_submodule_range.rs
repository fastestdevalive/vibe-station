//! Behaviour contract for `vst_git::submodule_range`: a submodule's checkout
//! compared with the pin of the worktree's BASE rev (not the parent's recorded
//! pin). Uses real temp repos; no daemon.

mod common;

use std::collections::HashMap;
use std::time::Duration;

use common::{git, git_fixture, rm_git_fixture};
use vst_git::git::{list_submodules, SubmoduleStatus};
use vst_git::submodule_range::{
    classify_pin, list_submodules_ranged, list_submodules_ranged_with_budget, recorded_pins,
    submodule_pins_at, BaseKind, BaseSpec, PinState,
};
use vst_testkit::GitFixture;

const BOGUS: &str = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

/// An outer repo with submodule `vendor/x` pinned at `s1`.
struct World {
    outer: GitFixture,
    origin: GitFixture,
    /// The submodule's own checkout inside the outer repo.
    co: GitFixture,
    s1: String,
    /// Outer commit BEFORE the submodule existed.
    pre_base: String,
    /// Outer commit that pins `vendor/x` at `s1`.
    base: String,
}

impl World {
    fn outer(&self) -> &str {
        self.outer.dir.to_str().unwrap()
    }
    fn co_dir(&self) -> &str {
        self.co.dir.to_str().unwrap()
    }
    /// A new empty commit in the submodule checkout; returns its sha.
    async fn sub_commit(&self, msg: &str) -> String {
        git(&self.co, &["commit", "--allow-empty", "-q", "-m", msg]).await;
        git(&self.co, &["rev-parse", "HEAD"]).await
    }
    async fn list(&self, base: BaseSpec<'_>) -> Vec<vst_git::git::SubmoduleInfo> {
        list_submodules_ranged(self.outer(), base).await
    }
    async fn row(&self, base: BaseSpec<'_>) -> vst_git::git::SubmoduleInfo {
        self.list(base).await.remove(0)
    }
    async fn done(self) {
        rm_git_fixture(&self.outer).await;
        rm_git_fixture(&self.origin).await;
    }
}

async fn world() -> World {
    let origin = git_fixture("vst-sr-origin").await;
    tokio::fs::write(origin.dir.join("f.txt"), "one\n")
        .await
        .unwrap();
    git(&origin, &["add", "f.txt"]).await;
    git(&origin, &["commit", "-q", "-m", "s1"]).await;
    let s1 = git(&origin, &["rev-parse", "HEAD"]).await;

    let outer = git_fixture("vst-sr-outer").await;
    git(
        &outer,
        &["commit", "--allow-empty", "-q", "-m", "outer init"],
    )
    .await;
    let pre_base = git(&outer, &["rev-parse", "HEAD"]).await;
    git(
        &outer,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            origin.dir.to_str().unwrap(),
            "vendor/x",
        ],
    )
    .await;
    git(&outer, &["commit", "-q", "-m", "add vendor/x"]).await;
    let base = git(&outer, &["rev-parse", "HEAD"]).await;

    let co = GitFixture {
        dir: outer.dir.join("vendor/x"),
    };
    git(&co, &["config", "user.email", "test@example.com"]).await;
    git(&co, &["config", "user.name", "Test"]).await;
    World {
        outer,
        origin,
        co,
        s1,
        pre_base,
        base,
    }
}

#[tokio::test]
async fn same_when_checkout_equals_the_base_pin() {
    let w = world().await;
    let r = w.row(BaseSpec::Rev(&w.base)).await;
    let b = r.base.expect("base");
    assert_eq!(b.kind, BaseKind::Same);
    assert_eq!(b.pin.as_deref(), Some(w.s1.as_str()));
    assert!(r.recorded);
    assert_eq!(r.dirty, 0);
    assert_eq!(r.head_branch.as_deref(), Some("main"));
    assert!(!r.probe_failed);
    w.done().await;
}

#[tokio::test]
async fn pushed_and_recorded_commits_still_read_as_ahead_of_the_base() {
    let w = world().await;
    w.sub_commit("s2").await;
    w.sub_commit("s3").await;
    // "Pushed": the commits exist on a remote too.
    let bare = git_fixture("vst-sr-bare").await;
    git(&bare, &["config", "receive.denyCurrentBranch", "ignore"]).await;
    git(&w.co, &["push", "-q", bare.dir.to_str().unwrap(), "main"]).await;
    // The outer branch records the new pointer.
    git(&w.outer, &["add", "vendor/x"]).await;
    git(&w.outer, &["commit", "-q", "-m", "bump vendor/x"]).await;

    let r = w.row(BaseSpec::Rev(&w.base)).await;
    let b = r.base.expect("base");
    assert_eq!(b.kind, BaseKind::Ahead);
    assert_eq!(b.ahead, Some(2));
    assert_eq!(b.behind, None);
    assert_eq!(b.pin.as_deref(), Some(w.s1.as_str()));
    assert!(r.recorded, "the pointer is committed");
    rm_git_fixture(&bare).await;
    w.done().await;
}

#[tokio::test]
async fn unrecorded_pointer_is_flagged_and_staging_it_records_it() {
    let w = world().await;
    w.sub_commit("s2").await;
    let r = w.row(BaseSpec::Rev(&w.base)).await;
    assert_eq!(r.base.as_ref().unwrap().kind, BaseKind::Ahead);
    assert!(!r.recorded);
    assert_eq!(r.recorded_sha.as_deref(), Some(w.s1.as_str()));

    git(&w.outer, &["add", "vendor/x"]).await;
    let r = w.row(BaseSpec::Rev(&w.base)).await;
    assert!(r.recorded, "a staged pointer counts as recorded");
}

#[tokio::test]
async fn differs_when_neither_side_contains_the_other() {
    let w = world().await;
    // The base moved the submodule to x1 (a sibling of the checkout's history).
    git(&w.co, &["checkout", "-q", "-b", "other"]).await;
    let x1 = w.sub_commit("x1").await;
    git(&w.outer, &["checkout", "-q", "-b", "basebranch"]).await;
    git(&w.outer, &["add", "vendor/x"]).await;
    git(&w.outer, &["commit", "-q", "-m", "base bumps"]).await;
    let base2 = git(&w.outer, &["rev-parse", "HEAD"]).await;
    // The branch's checkout diverged from s1 on its own.
    git(&w.co, &["checkout", "-q", "main"]).await;
    w.sub_commit("m2").await;

    let r = w.row(BaseSpec::Rev(&base2)).await;
    let b = r.base.expect("base");
    assert_eq!(b.kind, BaseKind::Differs);
    assert_eq!(b.ahead, Some(1), "m2 is only in the checkout");
    assert_eq!(b.behind, Some(1), "x1 is only in the pin");
    assert_eq!(b.pin.as_deref(), Some(x1.as_str()));
    w.done().await;
}

#[tokio::test]
async fn checkout_strictly_behind_the_pin_is_differs_with_zero_ahead() {
    let w = world().await;
    let a = w.sub_commit("a").await;
    git(&w.outer, &["add", "vendor/x"]).await;
    git(&w.outer, &["commit", "-q", "-m", "base at a"]).await;
    let base2 = git(&w.outer, &["rev-parse", "HEAD"]).await;
    git(&w.co, &["checkout", "-q", &w.s1]).await;

    let r = w.row(BaseSpec::Rev(&base2)).await;
    let b = r.base.expect("base");
    assert_eq!(b.kind, BaseKind::Differs);
    assert_eq!(b.ahead, Some(0));
    assert_eq!(b.behind, Some(1));
    assert_eq!(b.pin.as_deref(), Some(a.as_str()));
    assert_eq!(r.head_branch, None, "detached");
    w.done().await;
}

#[tokio::test]
async fn new_when_the_base_has_no_gitlink_at_the_path() {
    let w = world().await;
    let r = w.row(BaseSpec::Rev(&w.pre_base)).await;
    let b = r.base.expect("base");
    assert_eq!(b.kind, BaseKind::New);
    assert_eq!(b.pin, None);
    w.done().await;
}

#[tokio::test]
async fn missing_when_the_base_pin_is_not_in_the_submodule_store() {
    let w = world().await;
    git(
        &w.outer,
        &[
            "update-index",
            "--cacheinfo",
            &format!("160000,{BOGUS},vendor/x"),
        ],
    )
    .await;
    git(&w.outer, &["commit", "-q", "-m", "pin a commit nobody has"]).await;
    let base2 = git(&w.outer, &["rev-parse", "HEAD"]).await;

    let r = w.row(BaseSpec::Rev(&base2)).await;
    let b = r.base.expect("base");
    assert_eq!(b.kind, BaseKind::Missing);
    assert_eq!(b.pin.as_deref(), Some(BOGUS));

    // The commits route's helper agrees.
    assert_eq!(
        classify_pin(w.co_dir(), true, Some(BOGUS.into())).await,
        PinState::Missing(BOGUS.into())
    );
    assert_eq!(
        classify_pin(w.co_dir(), true, Some(w.s1.clone())).await,
        PinState::Present(w.s1.clone())
    );
    assert_eq!(classify_pin(w.co_dir(), true, None).await, PinState::NoPin);
    assert_eq!(
        classify_pin(w.co_dir(), false, Some(w.s1.clone())).await,
        PinState::NoBase
    );
    w.done().await;
}

#[tokio::test]
async fn dirty_counts_modified_and_untracked_independent_of_the_range() {
    let w = world().await;
    tokio::fs::write(w.co.dir.join("f.txt"), "changed\n")
        .await
        .unwrap();
    tokio::fs::write(w.co.dir.join("u.txt"), "new\n")
        .await
        .unwrap();
    let r = w.row(BaseSpec::Rev(&w.base)).await;
    assert_eq!(r.dirty, 2);
    assert_eq!(r.base.as_ref().unwrap().kind, BaseKind::Same);
    // And without a base.
    assert_eq!(w.row(BaseSpec::None).await.dirty, 2);
    w.done().await;
}

#[tokio::test]
async fn head_branch_is_the_checked_out_branch_not_the_gitmodules_one() {
    let w = world().await;
    git(
        &w.outer,
        &[
            "config",
            "-f",
            ".gitmodules",
            "submodule.vendor/x.branch",
            "release",
        ],
    )
    .await;
    let r = w.row(BaseSpec::None).await;
    assert_eq!(r.head_branch.as_deref(), Some("main"));
    assert_eq!(r.branch.as_deref(), Some("release"));

    git(&w.co, &["checkout", "-q", "-b", "feat"]).await;
    assert_eq!(
        w.row(BaseSpec::None).await.head_branch.as_deref(),
        Some("feat")
    );
    git(&w.co, &["checkout", "-q", "--detach"]).await;
    assert_eq!(w.row(BaseSpec::None).await.head_branch, None);
    w.done().await;
}

#[tokio::test]
async fn uninitialized_has_no_base_is_recorded_and_the_legacy_list_agrees() {
    let w = world().await;
    let dest = std::env::temp_dir().join(format!("vst-sr-clone-{}", std::process::id()));
    let _ = tokio::fs::remove_dir_all(&dest).await;
    git(
        &w.outer,
        &["clone", "-q", w.outer(), dest.to_str().unwrap()],
    )
    .await;

    let rows = list_submodules_ranged(dest.to_str().unwrap(), BaseSpec::Rev(&w.base)).await;
    assert_eq!(rows.len(), 1);
    let r = &rows[0];
    assert_eq!(r.status, SubmoduleStatus::Uninitialized);
    assert!(r.base.is_none() && !r.probe_failed);
    assert!(r.recorded);
    assert_eq!(r.dirty, 0);
    assert_eq!(r.head_branch, None);

    let legacy = list_submodules(dest.to_str().unwrap()).await;
    assert_eq!(legacy[0].status, SubmoduleStatus::Uninitialized);
    assert_eq!(
        legacy[0].sha.as_deref(),
        Some(w.s1.as_str()),
        "index gitlink"
    );
    assert!(legacy[0].base.is_none());

    let _ = tokio::fs::remove_dir_all(&dest).await;
    w.done().await;
}

#[tokio::test]
async fn conflicted_row_keeps_legacy_modified_and_has_no_base() {
    let w = world().await;
    git(&w.outer, &["branch", "bra"]).await;
    git(&w.outer, &["checkout", "-q", "bra"]).await;
    w.sub_commit("a").await;
    git(&w.outer, &["add", "vendor/x"]).await;
    git(&w.outer, &["commit", "-q", "-m", "A"]).await;
    git(&w.outer, &["checkout", "-q", "main"]).await;
    git(&w.co, &["checkout", "-q", &w.s1]).await;
    w.sub_commit("b").await;
    git(&w.outer, &["add", "vendor/x"]).await;
    git(&w.outer, &["commit", "-q", "-m", "B"]).await;
    // The merge conflicts on the gitlink; git exits non-zero, so run it raw.
    let _ = tokio::process::Command::new("git")
        .args(["-C", w.outer(), "merge", "-q", "bra"])
        .output()
        .await;

    let r = w.row(BaseSpec::Rev(&w.base)).await;
    assert_eq!(r.status, SubmoduleStatus::Modified);
    assert!(r.base.is_none());
    assert!(!r.probe_failed);
    w.done().await;
}

#[tokio::test]
async fn project_scope_and_unresolved_base_give_no_range() {
    let w = world().await;
    w.sub_commit("s2").await;
    assert!(w.row(BaseSpec::None).await.base.is_none());
    assert!(w.row(BaseSpec::Unresolved).await.base.is_none());
    w.done().await;
}

#[tokio::test]
async fn pins_and_recorded_are_batched_and_ignore_non_gitlinks() {
    let w = world().await;
    let other = git_fixture("vst-sr-origin2").await;
    git(&other, &["commit", "--allow-empty", "-q", "-m", "y1"]).await;
    let y1 = git(&other, &["rev-parse", "HEAD"]).await;
    git(
        &w.outer,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            other.dir.to_str().unwrap(),
            "vendor/y",
        ],
    )
    .await;
    tokio::fs::write(w.outer.dir.join("vendor/file.txt"), "x\n")
        .await
        .unwrap();
    git(&w.outer, &["add", "vendor/file.txt"]).await;
    git(&w.outer, &["commit", "-q", "-m", "second submodule"]).await;
    let head = git(&w.outer, &["rev-parse", "HEAD"]).await;

    let paths: Vec<String> = ["vendor/x", "vendor/y", "vendor/file.txt", "nope"]
        .into_iter()
        .map(String::from)
        .collect();
    let want: HashMap<String, String> = [
        ("vendor/x".to_string(), w.s1.clone()),
        ("vendor/y".to_string(), y1),
    ]
    .into_iter()
    .collect();
    assert_eq!(submodule_pins_at(w.outer(), &head, &paths).await, want);
    assert_eq!(recorded_pins(w.outer(), &paths).await, want);
    assert!(submodule_pins_at(w.outer(), &head, &[]).await.is_empty());

    // Both rows come out of one listing.
    let rows = w.list(BaseSpec::Rev(&head)).await;
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .all(|r| r.base.as_ref().unwrap().kind == BaseKind::Same));
    rm_git_fixture(&other).await;
    w.done().await;
}

#[tokio::test]
async fn a_failed_probe_keeps_the_last_value_or_reports_probe_failed() {
    let w = world().await;
    w.sub_commit("s2").await;
    let spec = BaseSpec::Rev(&w.base);

    // No earlier value: a zero budget fails every probe.
    let r = list_submodules_ranged_with_budget(w.outer(), spec, Duration::ZERO)
        .await
        .remove(0);
    assert!(r.probe_failed);
    assert!(r.base.is_none());

    // A good probe fills the cache; the same checkout then survives a failure.
    let good = w.row(spec).await;
    assert_eq!(good.base.as_ref().unwrap().kind, BaseKind::Ahead);
    let r = list_submodules_ranged_with_budget(w.outer(), spec, Duration::ZERO)
        .await
        .remove(0);
    assert!(!r.probe_failed);
    assert_eq!(r.base, good.base);

    // A moved checkout never reuses the stale value.
    w.sub_commit("s3").await;
    let r = list_submodules_ranged_with_budget(w.outer(), spec, Duration::ZERO)
        .await
        .remove(0);
    assert!(r.probe_failed);
    assert!(r.base.is_none());
    w.done().await;
}
