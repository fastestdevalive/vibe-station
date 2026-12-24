//! In-process HTTP + WS journey for Spaces: importKey idempotency, members, viaRule 409,
//! reorder, pin, layout rev conflict, auto-join, reset swap, purge, and delete pruning.

mod common;

use axum::http::StatusCode;
use serde_json::json;
use vst_types::rest::ordered_lists::PINNED_ALL;
use vst_types::{HomeId, LifecycleState};

use common::journey::{make_project, make_session, make_worktree, JourneyEnv};

#[tokio::test]
async fn spaces_journey() {
    let env = JourneyEnv::new();
    let proj_dir = env.home.join("proj");
    std::fs::create_dir_all(proj_dir.join("apps/web")).unwrap();

    let mut proj = make_project("p1", &proj_dir, true);
    let mut wt1 = make_worktree("wt1", &proj_dir.join("wt1"), "feat");
    let mut s_main = make_session("s-main", HomeId::Project("p1".into()), Some("wt1"));
    s_main.is_main = true;
    s_main.lifecycle.state = LifecycleState::WaitingForHuman;
    wt1.sessions.push(s_main);
    proj.worktrees.push(wt1);
    proj.direct_sessions
        .push(make_session("s-direct", HomeId::Project("p1".into()), None));
    env.store.add_project(proj).await.unwrap();

    // 1. Create space with layout + importKey -> rev 1; re-create same key -> same id.
    let (status, sp) = env
        .post_json(
            "/api/spaces",
            json!({
                "name": "Alpha",
                "icon": "rocket",
                "layout": { "version": 1, "tabs": [] },
                "importKey": "imp-1",
            }),
        )
        .await;
    assert!(status.is_success(), "create space failed: {status} {sp}");
    let space_id = sp["id"].as_str().unwrap().to_string();
    assert_eq!(sp["rev"], 1);

    let (status, sp2) = env
        .post_json(
            "/api/spaces",
            json!({ "name": "Beta", "importKey": "imp-1" }),
        )
        .await;
    assert!(status.is_success());
    assert_eq!(sp2["id"], space_id);

    // 2. Add worktree + dir members; rule member viaRule -> remove returns 409 member_via_rule.
    let (status, wt_add) = env
        .post_json(
            &format!("/api/spaces/{space_id}/members"),
            json!({ "kind": "worktree", "baseKind": "worktree", "baseId": "wt1" }),
        )
        .await;
    assert!(
        status.is_success(),
        "add worktree failed: {status} {wt_add}"
    );
    let wt_member_id = wt_add["member"]["id"].as_str().unwrap().to_string();

    let (status, dir_add) = env
        .post_json(
            &format!("/api/spaces/{space_id}/members"),
            json!({ "kind": "folder", "baseKind": "project", "baseId": "p1", "dir": "apps/web" }),
        )
        .await;
    assert!(status.is_success(), "add dir failed: {status} {dir_add}");
    let dir_member_id = dir_add["member"]["id"].as_str().unwrap().to_string();

    let (status, fetched) = env.get_json(&format!("/api/spaces/{space_id}")).await;
    assert_eq!(status, StatusCode::OK);
    let via_rule_member = fetched["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["sessionId"] == "s-main")
        .expect("viaRule member");
    assert_eq!(via_rule_member["viaRule"], true);
    let via_rule_id = via_rule_member
        .get("id")
        .unwrap()
        .as_str()
        .unwrap()
        .to_string();

    let (status, rm_err) = env
        .delete_json(&format!("/api/spaces/{space_id}/members/{via_rule_id}"))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(rm_err["error"], "member_via_rule");

    // 3. Reorder explicit members.
    let (status, _) = env
        .put_json(
            &format!("/api/spaces/{space_id}/members/order"),
            json!({ "ids": [dir_member_id, wt_member_id] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, reordered) = env.get_json(&format!("/api/spaces/{space_id}")).await;
    assert_eq!(status, StatusCode::OK);
    let explicit_ids: Vec<&str> = reordered["members"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["viaRule"].is_null())
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(
        explicit_ids,
        vec![dir_member_id.as_str(), wt_member_id.as_str()]
    );

    // 4. Pin -> space:<id> in pinned-all.
    let (status, pin_res) = env
        .patch_json(
            &format!("/api/spaces/{space_id}/pin"),
            json!({ "pinned": true }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(pin_res["pinnedAt"].is_string());
    assert!(env
        .store
        .get_ordered_list(PINNED_ALL)
        .await
        .item_ids
        .contains(&format!("space:{space_id}")));

    // 5. Space layout CAS + rev_conflict.
    let layout_uri = format!("/api/bases/layout?baseKind=space&baseId={space_id}&dir=");
    let (status, l1) = env
        .put_json(
            &layout_uri,
            json!({ "rev": 1, "clientId": "c1", "json": { "version": 1, "tabs": ["s-direct"] } }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(l1["rev"], 2);
    let (status, conflict) = env
        .put_json(
            &layout_uri,
            json!({ "rev": 1, "clientId": "c1", "json": { "version": 1 } }),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["error"], "rev_conflict");

    // 6. New session with spaceId auto-joins; reset swaps id; delete purges member.
    let (status, joined) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "direct",
                "projectId": "p1",
                "type": "agent",
                "cli": "claude",
                "channel": "json",
                "spaceId": space_id,
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert!(status.is_success());
    let joined_id = joined["id"].as_str().unwrap().to_string();

    let (status, reset) = env
        .post_json(
            &format!("/api/sessions/{joined_id}/reset"),
            json!({ "cli": "claude" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let swapped_id = reset["newSessionId"].as_str().unwrap().to_string();

    let (_, after_reset) = env.get_json(&format!("/api/spaces/{space_id}")).await;
    let member_sids: Vec<&str> = after_reset["members"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["sessionId"].as_str())
        .collect();
    assert!(!member_sids.contains(&joined_id.as_str()));
    assert!(member_sids.contains(&swapped_id.as_str()));

    let (status, _) = env
        .delete_json(&format!("/api/sessions/{swapped_id}"))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, after_purge) = env.get_json(&format!("/api/spaces/{space_id}")).await;
    assert!(!after_purge["members"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["sessionId"] == swapped_id));

    // 7. Put in "spaces" ordered list; delete space -> unpinned + "spaces" list pruned + layout gone.
    env.store
        .set_ordered_list("spaces", vec![space_id.clone(), "other".into()])
        .await;
    let (status, _) = env.delete_json(&format!("/api/spaces/{space_id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!env
        .store
        .get_ordered_list(PINNED_ALL)
        .await
        .item_ids
        .contains(&format!("space:{space_id}")));
    assert_eq!(
        env.store.get_ordered_list("spaces").await.item_ids,
        vec!["other".to_string()]
    );
    assert!(env
        .store
        .get_layout("space", &space_id, "")
        .await
        .unwrap()
        .is_none());
}
