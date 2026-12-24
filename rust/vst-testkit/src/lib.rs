#![forbid(unsafe_code)]
//! `vst-testkit` — shared test fixtures/helpers, dev-dep only.
//!
//! Ported from the TS `gitFixture.ts` and `daemon/src/__tests__/fixtures/*` so
//! no later part reinvents them. Crate body grows as later parts add fixture
//! builders; this is the part-00 foundation.

pub mod git_fixture;
pub mod proc_guard;

pub use git_fixture::{create_git_fixture, remove_git_fixture, GitFixture};
pub use proc_guard::{
    group_alive, native_daemon_tests_enabled, pid_alive, terminate_group, ChildGuard,
    DaemonHomeGuard, NATIVE_DAEMON_TESTS_ENV,
};

/// Construct a minimal [`vst_types::SessionRecord`] for tests. Callers can
/// override fields with struct-update syntax (`..session_record("id")`), so
/// adding fields to `SessionRecord` never breaks unrelated tests.
#[must_use]
pub fn session_record(id: impl Into<String>) -> vst_types::SessionRecord {
    vst_types::SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: vst_types::HomeId::Project("p1".to_string()),
        is_main: false,
        sort_order: 1.0,
        r#type: vst_types::SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: "vst-test".to_string(),
        use_tmux: false,
        channel: Some(vst_types::Channel::Json),
        lifecycle: vst_types::SessionLifecycle {
            state: vst_types::LifecycleState::NotStarted,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00Z".to_string(),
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
