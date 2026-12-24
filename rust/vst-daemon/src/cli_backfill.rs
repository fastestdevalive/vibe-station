//! One-shot boot backfill of `sessions.cli` for agent rows that predate the
//! `cli` column (FA §8): `mode.cli` → `account.cli` → leave `NULL`.

use std::collections::BTreeMap;

use vst_accounts::AccountsHandle;
use vst_agents::agent_setup::load_modes;
use vst_store::StoreHandle;
use vst_types::{CliId, SessionRecord, SessionType};

/// Idempotent boot backfill of `sessions.cli` using `modes.json` and the
/// accounts registry. Best-effort per project: returns one error string per
/// project that failed to update.
pub async fn backfill_session_clis(store: &StoreHandle, accounts: &AccountsHandle) -> Vec<String> {
    let modes = match load_modes().await {
        Ok(m) => m,
        Err(e) => {
            tracing::warn!(
                "[vst] cli backfill could not read modes.json (using accounts only): {e}"
            );
            Vec::new()
        }
    };
    let mode_clis: BTreeMap<String, CliId> = modes.into_iter().map(|m| (m.id, m.cli)).collect();
    let account_clis: BTreeMap<String, CliId> = accounts
        .list()
        .into_iter()
        .filter_map(|a| a.cli.parse::<CliId>().ok().map(|cli| (a.id, cli)))
        .collect();
    backfill_from_maps(store, &mode_clis, &account_clis).await
}

/// Core backfill logic over pre-resolved mode and account CLI maps.
pub async fn backfill_from_maps(
    store: &StoreHandle,
    mode_clis: &BTreeMap<String, CliId>,
    account_clis: &BTreeMap<String, CliId>,
) -> Vec<String> {
    let mut failures = Vec::new();
    if mode_clis.is_empty() && account_clis.is_empty() {
        return failures;
    }

    let resolve = |s: &SessionRecord| -> Option<CliId> {
        if s.r#type != SessionType::Agent || s.cli.is_some() {
            return None;
        }
        s.mode_id
            .as_deref()
            .and_then(|id| mode_clis.get(id).copied())
            .or_else(|| {
                s.account_id
                    .as_deref()
                    .and_then(|id| account_clis.get(id).copied())
            })
    };

    for project in store.get_all_projects().await {
        let stale = project
            .worktrees
            .iter()
            .flat_map(|w| &w.sessions)
            .chain(&project.direct_sessions)
            .any(|s| resolve(s).is_some());
        if !stale {
            continue;
        }
        let mode_clis = mode_clis.clone();
        let account_clis = account_clis.clone();
        let result = store
            .mutate_project(&project.id, move |p| {
                let stamp = |s: &mut SessionRecord| {
                    if s.r#type == SessionType::Agent && s.cli.is_none() {
                        s.cli = s
                            .mode_id
                            .as_deref()
                            .and_then(|id| mode_clis.get(id).copied())
                            .or_else(|| {
                                s.account_id
                                    .as_deref()
                                    .and_then(|id| account_clis.get(id).copied())
                            });
                    }
                };
                p.worktrees
                    .iter_mut()
                    .flat_map(|w| w.sessions.iter_mut())
                    .chain(p.direct_sessions.iter_mut())
                    .for_each(stamp);
                Ok(p.clone())
            })
            .await;
        if let Err(e) = result {
            failures.push(format!("{}: {e}", project.id));
        }
    }

    for vibe in store.get_all_vibes().await {
        let stale = vibe.chats.iter().any(|s| resolve(s).is_some());
        if !stale {
            continue;
        }
        let mode_clis = mode_clis.clone();
        let account_clis = account_clis.clone();
        let result = store
            .mutate_vibe(&vibe.id, move |v| {
                for s in &mut v.chats {
                    if s.r#type == SessionType::Agent && s.cli.is_none() {
                        s.cli = s
                            .mode_id
                            .as_deref()
                            .and_then(|id| mode_clis.get(id).copied())
                            .or_else(|| {
                                s.account_id
                                    .as_deref()
                                    .and_then(|id| account_clis.get(id).copied())
                            });
                    }
                }
                Ok(v.clone())
            })
            .await;
        if let Err(e) = result {
            failures.push(format!("vibe:{}: {e}", vibe.id));
        }
    }

    failures
}

#[cfg(test)]
mod tests {
    use super::*;
    use vst_types::{
        Channel, HomeId, LifecycleState, ProjectRecord, SessionLifecycle, SessionType, VibeRecord,
        WorktreeRecord,
    };

    fn make_agent(
        id: &str,
        home: HomeId,
        mode_id: Option<&str>,
        account_id: Option<&str>,
    ) -> SessionRecord {
        SessionRecord {
            id: id.to_string(),
            worktree_id: None,
            home,
            is_main: false,
            sort_order: 1.0,
            r#type: SessionType::Agent,
            mode_id: mode_id.map(str::to_string),
            mode_icon: None,
            account_id: account_id.map(str::to_string),
            name: None,
            name_source: None,
            tmux_name: format!("vst-{id}"),
            use_tmux: false,
            channel: Some(Channel::Json),
            lifecycle: SessionLifecycle {
                state: LifecycleState::Idle,
                reason: None,
                last_transition_at: "2026-01-01T00:00:00.000Z".to_string(),
            },
            transcript_ref: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: None,
            pinned_at: None,
            initial_prompt: None,
            draft_prompt: None,
            draft_config: None,
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            parent_session_id: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: String::new(),
            cli: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }

    #[tokio::test]
    async fn backfill_resolves_mode_then_account_across_projects_and_vibes_idempotently() {
        let dir = tempfile::tempdir().unwrap();
        let store = StoreHandle::open(dir.path().join("t.db")).unwrap();

        let mut wt_sess = make_agent("s-wt", HomeId::Project("p1".into()), Some("m-codex"), None);
        wt_sess.worktree_id = Some("w1".into());
        let direct_sess = make_agent(
            "s-dir",
            HomeId::Project("p1".into()),
            None,
            Some("acc-claude"),
        );
        let mut already = make_agent(
            "s-keep",
            HomeId::Project("p1".into()),
            Some("m-codex"),
            None,
        );
        already.cli = Some(CliId::Agy);
        let mut term = make_agent(
            "s-term",
            HomeId::Project("p1".into()),
            None,
            Some("acc-claude"),
        );
        term.r#type = SessionType::Terminal;

        store
            .add_project(ProjectRecord {
                id: "p1".into(),
                absolute_path: "/tmp/p1".into(),
                prefix: "vs".into(),
                is_git: true,
                default_branch: Some("main".into()),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                hidden: None,
                direct_sessions: vec![direct_sess, already, term],
                direct_session_seq: None,
                worktrees: vec![WorktreeRecord {
                    id: "w1".into(),
                    name: None,
                    name_source: None,
                    branch: "main".into(),
                    branch_is_placeholder: Some(false),
                    base_branch: "main".into(),
                    base_sha: "abc".into(),
                    created_at: "2026-01-01T00:00:00.000Z".into(),
                    pinned_at: None,
                    hidden_at: None,
                    sort_order: 1.0,
                    terminal_seq: None,
                    agent_seq: None,
                    lsp_enabled: None,
                    sessions: vec![wt_sess],
                    open_files: vec![],
                }],
                next_worktree_num: None,
                lsp_enabled: None,
                open_files: vec![],
                icon: None,
                icon_placeholder: None,
                pinned_at: None,
            })
            .await
            .unwrap();

        let vibe_sess = make_agent("s-vibe", HomeId::Vibe("v1".into()), Some("m-codex"), None);
        store
            .add_vibe(VibeRecord {
                id: "v1".into(),
                name: "Scout".into(),
                icon: "bot".into(),
                folder: "/tmp/v1".into(),
                default_cli: CliId::Claude,
                default_mode_id: None,
                default_model: None,
                pinned_at: None,
                created_at: "2026-01-01T00:00:00.000Z".into(),
                last_activity_at: None,
                chats: vec![vibe_sess],
            })
            .await
            .unwrap();

        let mode_clis = BTreeMap::from([("m-codex".to_string(), CliId::Codex)]);
        let account_clis = BTreeMap::from([("acc-claude".to_string(), CliId::Claude)]);

        let failures = backfill_from_maps(&store, &mode_clis, &account_clis).await;
        assert!(failures.is_empty());

        assert_eq!(
            store.find_session("s-wt").await.unwrap().1.cli,
            Some(CliId::Codex)
        );
        assert_eq!(
            store.find_session("s-dir").await.unwrap().1.cli,
            Some(CliId::Claude)
        );
        assert_eq!(
            store.find_session("s-keep").await.unwrap().1.cli,
            Some(CliId::Agy)
        );
        assert_eq!(store.find_session("s-term").await.unwrap().1.cli, None);
        assert_eq!(
            store.find_session("s-vibe").await.unwrap().1.cli,
            Some(CliId::Codex)
        );

        // Second pass is idempotent.
        let failures2 = backfill_from_maps(&store, &mode_clis, &account_clis).await;
        assert!(failures2.is_empty());
    }
}
