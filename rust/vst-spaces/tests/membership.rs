use std::sync::Arc;

use tempfile::TempDir;
use vst_spaces::membership::{
    dir_matches_prefix, normalize_new_member, resolve_members_and_needs_you, NormalizedMember,
};
use vst_spaces::{DeleteScope, SpaceError, SpaceService};
use vst_store::spaces::SpaceMemberRow;
use vst_store::StoreHandle;
use vst_testkit::session_record;
use vst_types::domain::{
    HomeId, LifecycleState, PrState, PrStatus, ProjectRecord, SessionLifecycle, SessionRecord,
    WorktreeRecord,
};
use vst_types::events::Broadcaster;
use vst_types::rest::spaces::{
    CreateSpaceBody, NewSpaceMember, PatchSpaceBody, SpaceBaseKind, SpaceMemberKind,
};

fn setup_store() -> (TempDir, StoreHandle) {
    let dir = TempDir::new().unwrap();
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    (dir, store)
}

fn make_session(
    id: &str,
    project_id: &str,
    worktree_id: Option<&str>,
    dir: &str,
    state: LifecycleState,
) -> SessionRecord {
    let mut s = session_record(id);
    s.home = HomeId::Project(project_id.to_string());
    s.worktree_id = worktree_id.map(ToString::to_string);
    s.dir = dir.to_string();
    s.lifecycle = SessionLifecycle {
        state,
        last_transition_at: "2026-12-20T00:00:00.000Z".to_string(),
        reason: None,
    };
    s
}

#[test]
fn normalize_rejects_project_and_vibe_and_normalizes_empty_worktree_folder() {
    let proj = normalize_new_member(&NewSpaceMember {
        kind: "project".to_string(),
        session_id: None,
        base_kind: None,
        base_id: Some("p1".to_string()),
        dir: None,
    });
    assert!(matches!(
        proj,
        Err(vst_spaces::membership::MembershipError::UnsupportedKind(_))
    ));

    let vibe = normalize_new_member(&NewSpaceMember {
        kind: "vibe".to_string(),
        session_id: None,
        base_kind: None,
        base_id: Some("v1".to_string()),
        dir: None,
    });
    assert!(matches!(
        vibe,
        Err(vst_spaces::membership::MembershipError::UnsupportedKind(_))
    ));

    let wt_empty_dir = normalize_new_member(&NewSpaceMember {
        kind: "folder".to_string(),
        session_id: None,
        base_kind: Some(SpaceBaseKind::Worktree),
        base_id: Some("w1".to_string()),
        dir: Some(String::new()),
    })
    .unwrap();
    assert_eq!(
        wt_empty_dir,
        NormalizedMember::Worktree {
            worktree_id: "w1".to_string()
        }
    );

    let proj_empty_dir = normalize_new_member(&NewSpaceMember {
        kind: "folder".to_string(),
        session_id: None,
        base_kind: Some(SpaceBaseKind::Project),
        base_id: Some("p1".to_string()),
        dir: Some(String::new()),
    });
    assert!(matches!(
        proj_empty_dir,
        Err(vst_spaces::membership::MembershipError::UnsupportedKind(_))
    ));
}

#[test]
fn dir_prefix_respects_component_boundary() {
    assert!(dir_matches_prefix("packages/app", "packages"));
    assert!(dir_matches_prefix("packages/app/src", "packages/app"));
    assert!(!dir_matches_prefix("packages-extra", "packages"));
}

#[test]
fn resolve_members_marks_covered_and_via_rule_and_dedupes_needs_you() {
    let s1 = make_session(
        "s1",
        "p1",
        Some("w1"),
        "packages/a",
        LifecycleState::WaitingForHuman,
    );
    let mut s2 = make_session(
        "s2",
        "p1",
        Some("w1"),
        "packages/b",
        LifecycleState::WaitingForHuman,
    );
    s2.pr = Some(PrStatus {
        state: PrState::Open,
        number: Some(1),
        url: None,
        checked_at: "2026-12-20T00:00:00.000Z".to_string(),
        error: None,
        error_kind: None,
        pr_branch: None,
        stale_since: None,
        provider: None,
    });
    let s3 = make_session("s3", "p1", None, "", LifecycleState::WaitingForHuman);

    let rows = vec![
        SpaceMemberRow {
            id: "m-s1".to_string(),
            space_id: "sp1".to_string(),
            kind: "session".to_string(),
            session_id: Some("s1".to_string()),
            base_kind: None,
            base_id: None,
            dir: None,
            position: 1.0,
            added_at: "2026-12-20T00:00:00.000Z".to_string(),
            direct: true,
        },
        SpaceMemberRow {
            id: "m-w1".to_string(),
            space_id: "sp1".to_string(),
            kind: "worktree".to_string(),
            session_id: None,
            base_kind: Some("worktree".to_string()),
            base_id: Some("w1".to_string()),
            dir: None,
            position: 2.0,
            added_at: "2026-12-20T00:00:00.000Z".to_string(),
            direct: true,
        },
    ];

    let (members, needs_you) = resolve_members_and_needs_you("sp1", &rows, &[s1, s2, s3]);
    assert_eq!(members.len(), 3);
    let m_s1 = members.iter().find(|m| m.id == "m-s1").unwrap();
    assert_eq!(m_s1.covered, Some(true));
    assert_eq!(m_s1.via_rule, None);

    let m_s2 = members
        .iter()
        .find(|m| m.session_id.as_deref() == Some("s2"))
        .unwrap();
    assert_eq!(m_s2.via_rule, Some(true));
    assert_eq!(m_s2.kind, SpaceMemberKind::Session);

    // s1 counts once (not twice), s2 has open PR so does not count, s3 is not in space.
    assert_eq!(needs_you, 1);
}

#[tokio::test]
async fn membership_table_concurrent_adds_and_idempotent_import() {
    let (_dir, store) = setup_store();
    let broadcaster = Broadcaster::new(64);

    let s1 = make_session(
        "s1",
        "p1",
        Some("w1"),
        "src",
        LifecycleState::WaitingForHuman,
    );
    let s2 = make_session("s2", "p1", Some("w1"), "src/sub", LifecycleState::Working);
    let s3 = make_session("s3", "p1", None, "docs", LifecycleState::WaitingForHuman);
    store
        .add_project(ProjectRecord {
            id: "p1".to_string(),
            absolute_path: "/tmp/p1".to_string(),
            prefix: "p".to_string(),
            is_git: true,
            default_branch: Some("main".to_string()),
            created_at: "2026-12-20T00:00:00.000Z".to_string(),
            hidden: None,
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
            direct_session_seq: None,
            next_worktree_num: None,
            lsp_enabled: None,
            open_files: vec![],
            worktrees: vec![WorktreeRecord {
                id: "wt1".to_string(),
                branch: "feat".to_string(),
                base_branch: "main".to_string(),
                base_sha: "abc123".to_string(),
                branch_is_placeholder: None,
                name: None,
                name_source: None,
                sort_order: 1.0,
                pinned_at: None,
                hidden_at: None,
                terminal_seq: None,
                agent_seq: None,
                lsp_enabled: None,
                created_at: "2026-12-20T00:00:00.000Z".to_string(),
                sessions: vec![s1.clone(), s2.clone()],
                open_files: vec![],
            }],
            direct_sessions: vec![s3.clone()],
        })
        .await
        .unwrap();

    let svc = Arc::new(SpaceService::new(store.clone(), broadcaster.clone()));

    // Idempotent importKey create
    let (sp_a, created_a) = svc
        .create(CreateSpaceBody {
            name: "Imported".to_string(),
            icon: None,
            members: None,
            layout: None,
            import_key: Some("ws-legacy-1".to_string()),
        })
        .await
        .unwrap();
    assert!(created_a);
    let (sp_b, created_b) = svc
        .create(CreateSpaceBody {
            name: "Imported Again".to_string(),
            icon: None,
            members: None,
            layout: None,
            import_key: Some("ws-legacy-1".to_string()),
        })
        .await
        .unwrap();
    assert!(!created_b);
    assert_eq!(sp_a.id, sp_b.id);

    // Add s1 directly, then add worktree wt1 -> s1 is absorbed, s2 appears viaRule
    let r1 = svc
        .add_member(
            &sp_a.id,
            NewSpaceMember {
                kind: "session".to_string(),
                session_id: Some("s1".to_string()),
                base_kind: None,
                base_id: None,
                dir: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(r1.already, None);

    let r_wt = svc
        .add_member(
            &sp_a.id,
            NewSpaceMember {
                kind: "worktree".to_string(),
                session_id: None,
                base_kind: Some(SpaceBaseKind::Worktree),
                base_id: Some("wt1".to_string()),
                dir: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(r_wt.absorbed, vec![r1.member.id.clone()]);

    // Removing s2 (viaRule only) -> MemberViaRule
    let sp_now = svc.get(&sp_a.id).await.unwrap().unwrap();
    let s2_member = sp_now
        .members
        .iter()
        .find(|m| m.session_id.as_deref() == Some("s2"))
        .unwrap();
    let err = svc
        .remove_member(&sp_a.id, &s2_member.id)
        .await
        .unwrap_err();
    assert!(matches!(err, SpaceError::MemberViaRule));

    // Adding s2 while covered -> already=true, but recorded direct so it survives removing wt1
    let r2_direct = svc
        .add_member(
            &sp_a.id,
            NewSpaceMember {
                kind: "session".to_string(),
                session_id: Some("s2".to_string()),
                base_kind: None,
                base_id: None,
                dir: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(r2_direct.already, Some(true));

    // Remove wt1 -> s1 and s2 stay (both direct)
    svc.remove_member(&sp_a.id, &r_wt.member.id).await.unwrap();
    let sp_after_wt_rm = svc.get(&sp_a.id).await.unwrap().unwrap();
    assert_eq!(sp_after_wt_rm.members.len(), 2);

    // Concurrent adds of s3 + folder(project, p1, "docs") serialize cleanly under lock
    let svc1 = Arc::clone(&svc);
    let svc2 = Arc::clone(&svc);
    let sid = sp_a.id.clone();
    let sid2 = sp_a.id.clone();
    let (res_a, res_b) = tokio::join!(
        svc1.add_member(
            &sid,
            NewSpaceMember {
                kind: "session".to_string(),
                session_id: Some("s3".to_string()),
                base_kind: None,
                base_id: None,
                dir: None,
            },
        ),
        svc2.add_member(
            &sid2,
            NewSpaceMember {
                kind: "folder".to_string(),
                session_id: None,
                base_kind: Some(SpaceBaseKind::Project),
                base_id: Some("p1".to_string()),
                dir: Some("docs".to_string()),
            },
        )
    );
    assert!(res_a.is_ok() && res_b.is_ok());

    // swap_session_id dedupes when target is already in the space
    svc.swap_session_id("s1", "s2").await;
    let sp_swapped = svc.get(&sp_a.id).await.unwrap().unwrap();
    let s1_count = sp_swapped
        .members
        .iter()
        .filter(|m| m.session_id.as_deref() == Some("s1"))
        .count();
    let s2_count = sp_swapped
        .members
        .iter()
        .filter(|m| m.session_id.as_deref() == Some("s2"))
        .count();
    assert_eq!(s1_count, 0);
    assert_eq!(s2_count, 1);

    // purge_members_for_deleted drops s2
    vst_spaces::service::purge_members_for_deleted(
        &store,
        &broadcaster,
        DeleteScope::Session { session_id: "s2" },
    )
    .await;
    let sp_purged = svc.get(&sp_a.id).await.unwrap().unwrap();
    assert!(!sp_purged
        .members
        .iter()
        .any(|m| m.session_id.as_deref() == Some("s2")));

    // Patch name/icon
    let patched = svc
        .patch(
            &sp_a.id,
            PatchSpaceBody {
                name: Some("Renamed".to_string()),
                icon: Some(Some("rocket".to_string())),
            },
        )
        .await
        .unwrap();
    assert_eq!(patched.name, "Renamed");
    assert_eq!(patched.icon.as_deref(), Some("rocket"));
}

#[test]
fn rule_member_added_at_uses_covering_rule() {
    let rule_added_at = "2026-12-01T12:34:56.789Z";
    let s = make_session("s1", "p1", Some("w1"), "apps/web", LifecycleState::Working);
    let rows = vec![SpaceMemberRow {
        id: "m1".to_string(),
        space_id: "sp1".to_string(),
        kind: "worktree".to_string(),
        session_id: None,
        base_kind: None,
        base_id: Some("w1".to_string()),
        dir: None,
        position: 1.0,
        added_at: rule_added_at.to_string(),
        direct: true,
    }];
    let (resolved, _) = resolve_members_and_needs_you("sp1", &rows, &[s]);
    let via_rule = resolved
        .iter()
        .find(|m| m.session_id.as_deref() == Some("s1"))
        .expect("via-rule member");
    assert_eq!(via_rule.added_at, rule_added_at);
}

#[test]
fn rules_cover_agents_only() {
    let agent = make_session("s1", "p1", Some("w1"), "", LifecycleState::Working);
    let mut terminal = make_session("t1", "p1", Some("w1"), "", LifecycleState::Working);
    terminal.r#type = vst_types::domain::SessionType::Terminal;
    let rows = vec![SpaceMemberRow {
        id: "m1".to_string(),
        space_id: "sp1".to_string(),
        kind: "worktree".to_string(),
        session_id: None,
        base_kind: None,
        base_id: Some("w1".to_string()),
        dir: None,
        position: 1.0,
        added_at: "2026-12-01T00:00:00.000Z".to_string(),
        direct: true,
    }];
    let sessions = [agent, terminal];
    let (members, _) = resolve_members_and_needs_you("sp1", &rows, &sessions);
    let listed: Vec<&str> = members
        .iter()
        .filter_map(|m| m.session_id.as_deref())
        .collect();
    assert_eq!(listed, vec!["s1"]);
    let candidate = NormalizedMember::Session {
        session_id: "t1".to_string(),
    };
    assert!(!vst_spaces::membership::is_already_covered(
        &candidate, &rows, &sessions
    ));
}
