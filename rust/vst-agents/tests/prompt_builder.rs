//! Behavior contract for `vst_agents::prompt_builder` — ports
//! `daemon/src/__tests__/promptBuilder.test.ts` (the 3-layer L1/L2/L3 builder +
//! richChat Decision 10 split).

use std::path::PathBuf;

use vst_agents::prompt_builder::{
    build_direct_prompt, build_prompt, reset_skill_cache_for_test, resolve_self_name,
    wants_self_name, BuildDirectPromptInput, BuildPromptInput, SelfName,
};
use vst_types::{
    LifecycleState, ProjectRecord, SessionLifecycle, SessionNameSource, SessionRecord, SessionType,
    WorktreeRecord,
};

fn make_project(path: &str) -> ProjectRecord {
    ProjectRecord {
        id: "my-project".into(),
        absolute_path: path.into(),
        prefix: "mypr".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: None,
        worktrees: vec![],
        next_worktree_num: None,
        lsp_enabled: None,
        open_files: vec![],
    }
}

fn make_worktree() -> WorktreeRecord {
    WorktreeRecord {
        name_source: None,
        id: "wt-mypr-1".into(),
        name: None,
        branch: "fix-auth".into(),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "abc1234abc1234abc1234abc1234abc1234abc123".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 0.0,
        terminal_seq: None,
        agent_seq: None,
        lsp_enabled: None,
        sessions: vec![],
        open_files: vec![],
    }
}

fn session(id: &str) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        project_id: "my-project".into(),
        is_main: true,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("vr-mypr-1-{id}"),
        use_tmux: true,
        channel: None,
        lifecycle: SessionLifecycle {
            state: LifecycleState::Working,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00.000Z".into(),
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
    }
}

fn with_temp_rule(dir: &PathBuf, name: &str, content: &str) {
    std::fs::create_dir_all(dir.join(".vibe-station")).unwrap();
    if name == "AGENTS.md" {
        std::fs::write(dir.join("AGENTS.md"), content).unwrap();
    } else {
        std::fs::write(dir.join(".vibe-station").join("rules.md"), content).unwrap();
    }
}

#[test]
fn build_prompt_contains_l1_and_l2() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let project = make_project(tmp.path().to_str().unwrap());
    let worktree = make_worktree();
    let r = build_prompt(&BuildPromptInput {
        project,
        worktree,
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(r.system_prompt.len() > 50);
    assert!(r.system_prompt.contains("my-project"));
    assert!(r.system_prompt.contains("fix-auth"));
    assert!(r.system_prompt.contains("main"));
}

#[test]
fn build_prompt_includes_mode_context_when_provided() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let r = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: Some("You are fixing a bug. Open a PR when done.".into()),
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(r.system_prompt.contains("You are fixing a bug"));
    assert!(r.system_prompt.contains("## Mode Instructions"));
}

#[test]
fn build_prompt_omits_mode_when_absent() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let r = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(!r.system_prompt.contains("## Mode Instructions"));
}

#[test]
fn build_prompt_sets_task_prompt() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let r = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: None,
        user_prompt: Some("Fix the login bug".into()),
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert_eq!(r.task_prompt.as_deref(), Some("Fix the login bug"));
}

#[test]
fn build_prompt_task_prompt_absent_without_user_prompt() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let r = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(r.task_prompt.is_none());
}

#[test]
fn build_prompt_reads_agents_md_l3() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    with_temp_rule(
        &tmp.path().to_path_buf(),
        "AGENTS.md",
        "# Rules\nAlways write tests.",
    );
    let r = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(r.system_prompt.contains("Always write tests."));
}

#[test]
fn build_prompt_falls_back_to_rules_md() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    with_temp_rule(
        &tmp.path().to_path_buf(),
        "rules.md",
        "Custom rule: no console.log.",
    );
    let r = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(r.system_prompt.contains("Custom rule: no console.log."));
}

#[test]
fn build_prompt_works_without_rules() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let r = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(r.system_prompt.len() > 50);
}

#[test]
fn build_prompt_includes_sibling_sessions() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let mut worktree = make_worktree();
    worktree.sessions = vec![session("sess-1")];
    let r = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree,
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(r.system_prompt.contains("sess-1"));
}

#[test]
fn rich_chat_splits_subagent_section() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let project = make_project(tmp.path().to_str().unwrap());
    let worktree = make_worktree();
    let with = build_prompt(&BuildPromptInput {
        project: project.clone(),
        worktree: worktree.clone(),
        mode_context: None,
        user_prompt: None,
        rich_chat: true,
        self_name: SelfName::Off,
    });
    let without = build_prompt(&BuildPromptInput {
        project,
        worktree,
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(with.system_prompt.contains("Subagents (Rich Chat only)"));
    assert!(!without.system_prompt.contains("Subagents (Rich Chat only)"));
    assert!(with
        .system_prompt
        .contains("Rendering HTML (Rich Chat only)"));
    assert!(!without
        .system_prompt
        .contains("Rendering HTML (Rich Chat only)"));
}

#[test]
fn rich_chat_html_section_states_constraints() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let with = build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: None,
        user_prompt: None,
        rich_chat: true,
        self_name: SelfName::Off,
    });
    assert!(with.system_prompt.contains("data: URIs"));
    assert!(with.system_prompt.contains("No JavaScript"));
    assert!(with.system_prompt.contains("256 KiB"));
}

#[test]
fn rich_chat_default_equals_explicit_false() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let project = make_project(tmp.path().to_str().unwrap());
    let worktree = make_worktree();
    let default = build_prompt(&BuildPromptInput {
        project: project.clone(),
        worktree: worktree.clone(),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    let explicit = build_prompt(&BuildPromptInput {
        project,
        worktree,
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert_eq!(default.system_prompt, explicit.system_prompt);

    let dproject = make_project(tmp.path().to_str().unwrap());
    let dd = build_direct_prompt(&BuildDirectPromptInput {
        project: dproject.clone(),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    let de = build_direct_prompt(&BuildDirectPromptInput {
        project: dproject,
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert_eq!(dd.system_prompt, de.system_prompt);
}

#[test]
fn build_direct_prompt_rich_chat() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let with = build_direct_prompt(&BuildDirectPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        mode_context: None,
        user_prompt: None,
        rich_chat: true,
        self_name: SelfName::Off,
    });
    let without = build_direct_prompt(&BuildDirectPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name: SelfName::Off,
    });
    assert!(with.system_prompt.contains("Subagents (Rich Chat only)"));
    assert!(!without.system_prompt.contains("Subagents (Rich Chat only)"));
}

#[test]
fn artifacts_hint_depends_on_channel() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    let build = |rich_chat: bool| {
        build_prompt(&BuildPromptInput {
            project: make_project(tmp.path().to_str().unwrap()),
            worktree: make_worktree(),
            mode_context: None,
            user_prompt: None,
            rich_chat,
            self_name: SelfName::Off,
        })
        .system_prompt
    };
    let terminal = build(false);
    assert!(terminal.contains("vst artifact add <path> [<path>...]"));
    assert!(terminal.contains("outside the project"));
    assert!(terminal.contains("what the user asked for or will want to open"));
    assert!(terminal.contains("Do not register scratch, intermediate, temp or log files"));
    assert!(!terminal.contains("must be registered"));
    assert!(!terminal.contains("added to the Artifacts tab automatically"));
    let rich = build(true);
    assert!(rich.contains("vst artifact add"));
    assert!(rich.contains("added to the Artifacts tab automatically"));
    assert!(rich.contains("Only deliverables, never scratch or log files"));
    assert!(rich.contains("Do not register scratch, intermediate, temp or log files"));
}

#[test]
fn system_prompt_forbids_killing_by_name_for_tty_and_rich_chat() {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    for rich_chat in [false, true] {
        let r = build_prompt(&BuildPromptInput {
            project: make_project(tmp.path().to_str().unwrap()),
            worktree: make_worktree(),
            mode_context: None,
            user_prompt: None,
            rich_chat,
            self_name: SelfName::Off,
        });
        assert!(
            r.system_prompt
                .contains("Never kill processes by name or pattern"),
            "rich_chat={rich_chat}"
        );
    }
}

fn wt_prompt(self_name: SelfName) -> String {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    build_prompt(&BuildPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        worktree: make_worktree(),
        mode_context: Some("mode".into()),
        user_prompt: None,
        rich_chat: false,
        self_name,
    })
    .system_prompt
}

fn direct_prompt(self_name: SelfName) -> String {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    build_direct_prompt(&BuildDirectPromptInput {
        project: make_project(tmp.path().to_str().unwrap()),
        mode_context: None,
        user_prompt: None,
        rich_chat: false,
        self_name,
    })
    .system_prompt
}

#[test]
fn session_section_asks_for_agent_name_only() {
    for p in [
        wt_prompt(SelfName::Session),
        direct_prompt(SelfName::Session),
    ] {
        assert!(p.contains("## Name this session\n"));
        assert!(p.contains("vst agent name"));
        assert!(!p.contains("vst worktree name"));
        // Direct and non-main agents name themselves after their work.
        assert!(!p.contains("vst agent name \"Main\""));
    }
}

#[test]
fn session_and_worktree_section_asks_for_both() {
    let p = wt_prompt(SelfName::SessionAndWorktree);
    assert!(p.contains("## Name this session and its worktree"));
    // The main agent is `Main` by default, its role when more agents join.
    assert!(p.contains("vst agent name \"Main\""));
    assert!(p.contains("more agents will be created in this worktree"));
    assert!(p.contains("vst worktree name"));
}

#[test]
fn self_name_off_has_no_section() {
    for p in [wt_prompt(SelfName::Off), direct_prompt(SelfName::Off)] {
        assert!(!p.contains("vst agent name"));
        assert!(!p.contains("vst worktree name"));
    }
}

#[test]
fn self_name_section_comes_first_on_every_task() {
    for p in [
        wt_prompt(SelfName::Session),
        wt_prompt(SelfName::SessionAndWorktree),
        direct_prompt(SelfName::Session),
    ] {
        assert!(p.contains("before any other tool call and before you reply"));
        assert!(p.contains("including a plain question"));
        assert!(p.contains("exactly once"));
        assert!(p.contains("don't mention"));
        assert!(!p.contains("before your first edit"));
        assert!(p.contains("Don't reuse or reorder the"));
    }
    // Without project rules (no L3) the section is still the prompt's tail.
    assert!(wt_prompt(SelfName::SessionAndWorktree)
        .trim_end()
        .ends_with("If one fails, ignore it and carry on."));
    assert!(direct_prompt(SelfName::Session)
        .trim_end()
        .ends_with("If it fails, ignore it and carry on."));
}

/// System prompts built over a project whose AGENTS.md has no trailing
/// newline: one worktree prompt per `self_names` entry, then one direct prompt.
fn prompts_with_rules(self_names: [SelfName; 2], direct: SelfName) -> Vec<String> {
    reset_skill_cache_for_test();
    let tmp = tempfile::tempdir().unwrap();
    with_temp_rule(
        &tmp.path().to_path_buf(),
        "AGENTS.md",
        "# Rules\nRULE-MARKER",
    );
    let path = tmp.path().to_str().unwrap();
    let mut out: Vec<String> = self_names
        .into_iter()
        .map(|self_name| {
            build_prompt(&BuildPromptInput {
                project: make_project(path),
                worktree: make_worktree(),
                mode_context: Some("mode".into()),
                user_prompt: None,
                rich_chat: false,
                self_name,
            })
            .system_prompt
        })
        .collect();
    out.push(
        build_direct_prompt(&BuildDirectPromptInput {
            project: make_project(path),
            mode_context: None,
            user_prompt: None,
            rich_chat: false,
            self_name: direct,
        })
        .system_prompt,
    );
    out
}

#[test]
fn self_name_section_is_last_after_project_rules() {
    let prompts = prompts_with_rules(
        [SelfName::Session, SelfName::SessionAndWorktree],
        SelfName::Session,
    );
    let tails = [
        "If it fails, ignore it and carry on.",
        "If one fails, ignore it and carry on.",
        "If it fails, ignore it and carry on.",
    ];
    for (p, tail) in prompts.iter().zip(tails) {
        let rule = p.find("RULE-MARKER").expect("rules present");
        let section = p.find("## Name this session").expect("section present");
        assert!(rule < section, "section must follow L3 rules");
        assert!(p.contains("RULE-MARKER\n\n## Name this session"));
        assert!(p.trim_end().ends_with(tail), "section must be last");
    }

    for p in prompts_with_rules([SelfName::Off, SelfName::Off], SelfName::Off) {
        assert!(p.trim_end().ends_with("RULE-MARKER"));
        assert!(!p.contains("## Name this session"));
    }
}

#[test]
fn resolver_picks_the_section() {
    let mut main = session("m1");
    main.is_main = true;
    assert_eq!(resolve_self_name(&main, true), SelfName::SessionAndWorktree);
    assert_eq!(resolve_self_name(&main, false), SelfName::Session);

    let mut sibling = session("s2");
    sibling.is_main = false;
    assert_eq!(resolve_self_name(&sibling, true), SelfName::Session);

    let mut named = main.clone();
    named.name_source = Some(SessionNameSource::User);
    assert_eq!(resolve_self_name(&named, true), SelfName::Off);
    let mut sub = main.clone();
    sub.parent_session_id = Some("p".into());
    assert_eq!(resolve_self_name(&sub, true), SelfName::Off);
}

#[test]
fn worktree_auto_named_state() {
    let mut w = make_worktree();
    w.name = Some("slug".into());
    w.name_source = Some(SessionNameSource::Auto);
    assert!(w.is_auto_named());
    w.name_source = Some(SessionNameSource::User);
    assert!(!w.is_auto_named());
    w.name_source = Some(SessionNameSource::Agent);
    assert!(!w.is_auto_named());
    // Legacy (no source): no name → auto; a name nobody shares → user.
    w.name_source = None;
    w.sessions.clear();
    assert!(!w.is_auto_named());
    w.name = None;
    assert!(w.is_auto_named());
}

#[test]
fn wants_self_name_matches_placeholder_sources() {
    // Agent + no source → placeholder.
    assert!(wants_self_name(&session("s1")));
    // Agent + auto → heuristic placeholder.
    let mut auto = session("s2");
    auto.name_source = Some(SessionNameSource::Auto);
    assert!(wants_self_name(&auto));
    // User-named → never.
    let mut user = session("s3");
    user.name_source = Some(SessionNameSource::User);
    assert!(!wants_self_name(&user));
    // Agent-named → never.
    let mut agent = session("s4");
    agent.name_source = Some(SessionNameSource::Agent);
    assert!(!wants_self_name(&agent));
    // Plain terminal → never.
    let mut terminal = session("s5");
    terminal.r#type = SessionType::Terminal;
    assert!(!wants_self_name(&terminal));
    // Subagent → never (the parent's --prompt already names it).
    let mut subagent = session("s6");
    subagent.parent_session_id = Some("parent".into());
    assert!(!wants_self_name(&subagent));
    // Restored / reconnected (a conversation already exists) → never: it is mid-task.
    let mut resumed = session("s7");
    resumed.agent_chat_id = Some("chat".into());
    assert!(!wants_self_name(&resumed));
    let mut acp = session("s8");
    acp.acp_session_id = Some("acp".into());
    assert!(!wants_self_name(&acp));
}
