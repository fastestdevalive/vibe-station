//! Tests for `health`, `ordered_lists`, `settings`, `skills`, `fs`, and `attachments`
//! (07b dispatch #1).
//!
//! Every test contains explicit, assert!()-wrapped checks.
//! No bare `matches!(` calls without `assert!(`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use tempfile::tempdir;
use vst_agents::home::with_home;
use vst_agents::skill_resolution;
use vst_git::paths::Paths;
use vst_routes::attachments::{
    pending_upload_ref_path, sanitize_filename, AttachmentRouteError, AttachmentRoutes, UploadPart,
    MAX_FILE_BYTES,
};
use vst_routes::fs::{expand_tilde, FsRouteError, FsRoutes};
use vst_routes::health::HealthRoutes;
use vst_routes::modes::ModeRoutes;
use vst_routes::ordered_lists::{
    pin_to_top_list, remove_id, OrderedListsRouteError, OrderedListsRoutes, PinnedSnapshot,
};
use vst_routes::settings::{
    default_projects_dir, default_skill_paths, SettingsRouteError, SettingsRoutes,
};
use vst_routes::skills::SkillsRoutes;
use vst_store::StoreHandle;
use vst_types::domain::{
    Channel, CliId, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord, SessionType,
    WorktreeRecord,
};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::ordered_lists::{PutOrderedListBody, PINNED_ALL};
use vst_types::rest::settings::{FileScrollMap, MarkdownStyle, PatchSettingsBody};
use vst_types::ws::ServerMessage;
use vst_ws::state::attachment_registry::AttachmentRegistry;

fn init_git_repo(path: &Path) {
    let run = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(path)
            .status()
            .expect("git command failed");
        assert!(status.success(), "git command {:?} failed", args);
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.name", "Test Agent"]);
    run(&["config", "user.email", "test@agent.local"]);
    std::fs::write(path.join("README.md"), "# Test\n").unwrap();
    run(&["add", "README.md"]);
    run(&["commit", "-m", "Initial commit"]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Health Tests
// ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_health_route() {
    let started = Instant::now() - Duration::from_secs(42);
    let routes = HealthRoutes::new("1.2.3", 8080, started, "boot-x".to_string());
    let res = routes.health();

    assert!(res.ok);
    assert_eq!(res.version, "1.2.3");
    assert_eq!(res.port, 8080);
    assert!(res.uptime >= 42);
}

// ─────────────────────────────────────────────────────────────────────────────
// Ordered Lists Tests
// ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_ordered_lists_get_put_validation_and_broadcast() {
    let tmp = tempdir().unwrap();
    let db_path = tmp.path().join("vibe-station.db");
    let store = StoreHandle::open(&db_path).unwrap();
    let broadcaster = Broadcaster::new(32);
    let mut rx = broadcaster.subscribe();

    let routes = OrderedListsRoutes::new(store, broadcaster);

    // GET on invalid scopeKey returns 400
    let err = routes.get_ordered_list("invalid-scope").await.unwrap_err();
    assert_eq!(err.error_code(), "validation_error");
    assert!(matches!(err, OrderedListsRouteError::InvalidScopeKey(k) if k == "invalid-scope"));

    // GET initially empty
    let list = routes.get_ordered_list(PINNED_ALL).await.unwrap();
    assert_eq!(list.scope_key, PINNED_ALL);
    assert!(list.item_ids.is_empty());
    assert!(list.updated_at.is_none());

    // PUT validation: scopeKey must be pinned-all
    let err = routes
        .put_ordered_list(
            "wrong",
            PutOrderedListBody {
                item_ids: vec!["a".into()],
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, OrderedListsRouteError::InvalidScopeKey(_)));

    // PUT validation: max 500 items
    let too_many = (0..501).map(|i| format!("item-{}", i)).collect();
    let err = routes
        .put_ordered_list(PINNED_ALL, PutOrderedListBody { item_ids: too_many })
        .await
        .unwrap_err();
    assert!(matches!(err, OrderedListsRouteError::ItemIdsTooLong));

    // PUT valid
    let put_res = routes
        .put_ordered_list(
            PINNED_ALL,
            PutOrderedListBody {
                item_ids: vec!["id1".into(), "id2".into()],
            },
        )
        .await
        .unwrap();

    assert!(put_res.ok);
    assert_eq!(put_res.scope_key, PINNED_ALL);
    assert_eq!(put_res.item_ids, vec!["id1", "id2"]);
    assert!(!put_res.updated_at.is_empty());

    // Broadcast was sent
    let ev = rx.try_recv().unwrap();
    assert!(matches!(
        ev,
        ServerEvent::OrderedListUpdated {
            ref scope_key,
            ref item_ids,
            ..
        } if scope_key == PINNED_ALL && item_ids == &["id1", "id2"]
    ));

    // GET reflects update
    let list = routes.get_ordered_list(PINNED_ALL).await.unwrap();
    assert_eq!(list.item_ids, vec!["id1", "id2"]);
    assert!(list.updated_at.is_some());

    // The error text keeps the substring the web fallback keys on.
    let err = routes.get_ordered_list("invalid-scope").await.unwrap_err();
    assert!(err.to_string().contains("invalid scope key"));

    // `projects` scope: empty GET, PUT, broadcast, GET reflects.
    let list = routes.get_ordered_list("projects").await.unwrap();
    assert_eq!(list.scope_key, "projects");
    assert!(list.item_ids.is_empty());
    assert!(list.updated_at.is_none());
    let too_many: Vec<String> = (0..501).map(|i| format!("item-{i}")).collect();
    let err = routes
        .put_ordered_list("projects", PutOrderedListBody { item_ids: too_many })
        .await
        .unwrap_err();
    assert!(matches!(err, OrderedListsRouteError::ItemIdsTooLong));
    let put_res = routes
        .put_ordered_list(
            "projects",
            PutOrderedListBody {
                item_ids: vec!["p1".into(), "p2".into()],
            },
        )
        .await
        .unwrap();
    assert_eq!(put_res.scope_key, "projects");
    let ev = rx.try_recv().unwrap();
    assert!(matches!(
        ev,
        ServerEvent::OrderedListUpdated { ref scope_key, ref item_ids, .. }
            if scope_key == "projects" && item_ids == &["p1", "p2"]
    ));
    let list = routes.get_ordered_list("projects").await.unwrap();
    assert_eq!(list.item_ids, vec!["p1", "p2"]);
    // `pinned-all` is untouched by the `projects` write.
    let pinned = routes.get_ordered_list(PINNED_ALL).await.unwrap();
    assert_eq!(pinned.item_ids, vec!["id1", "id2"]);
}

fn v(xs: &[&str]) -> Vec<String> {
    xs.iter().map(|s| s.to_string()).collect()
}

/// Snapshot whose `live` set holds every id in `extra_live` plus the pinned ids.
fn snap(pinned: &[&str], extra_live: &[&str]) -> PinnedSnapshot {
    PinnedSnapshot {
        pinned: v(pinned),
        live: pinned
            .iter()
            .chain(extra_live)
            .map(|s| s.to_string())
            .collect(),
    }
}

#[test]
fn test_pin_to_top_list_rules() {
    // absent id
    assert_eq!(
        pin_to_top_list(&v(&["a", "b"]), &snap(&["c"], &["a", "b"]), "c"),
        Some(v(&["c", "a", "b"]))
    );
    // present mid => moved to 0
    assert_eq!(
        pin_to_top_list(&v(&["a", "b", "c"]), &snap(&["b", "a", "c"], &[]), "c"),
        Some(v(&["c", "a", "b"]))
    );
    // already first, nothing unlisted => None
    assert_eq!(
        pin_to_top_list(&v(&["a", "b"]), &snap(&["a", "b"], &[]), "a"),
        None
    );
    // empty stored list, pinned set seeds the list (newest first)
    assert_eq!(
        pin_to_top_list(&[], &snap(&["c", "b", "a"], &[]), "c"),
        Some(v(&["c", "b", "a"]))
    );
    // unlisted pins land between id and the stored list
    assert_eq!(
        pin_to_top_list(&v(&["x", "y"]), &snap(&["c", "a"], &["x", "y"]), "c"),
        Some(v(&["c", "a", "x", "y"]))
    );
    // under the cap, stored ids are kept as-is even when not in the snapshot
    // (the snapshot is read before the list lock, so they may be new)
    assert_eq!(
        pin_to_top_list(&v(&["gone", "x", "gone2"]), &snap(&["c"], &["x"]), "c"),
        Some(v(&["c", "gone", "x", "gone2"]))
    );
    // 500 cap truncates the tail
    let stored: Vec<String> = (0..500).map(|i| format!("s{i}")).collect();
    let mut live_snap = snap(&["n"], &[]);
    live_snap.live.extend(stored.iter().cloned());
    let out = pin_to_top_list(&stored, &live_snap, "n").unwrap();
    assert_eq!(out.len(), 500);
    assert_eq!(out[0], "n");
    assert_eq!(out[499], "s498");
    // under cap pressure dead ids are dropped first, so live ids survive it
    let mut dead_heavy: Vec<String> = (0..499).map(|i| format!("dead{i}")).collect();
    dead_heavy.push("keep".into());
    let out = pin_to_top_list(&dead_heavy, &snap(&["n"], &["keep"]), "n").unwrap();
    assert_eq!(out, v(&["n", "keep"]));
}

#[test]
fn test_remove_id_rules() {
    assert_eq!(remove_id(&v(&["a", "b"]), "z"), None);
    assert_eq!(remove_id(&v(&["a", "b"]), "a"), Some(v(&["b"])));
}

// ─────────────────────────────────────────────────────────────────────────────
// Settings Tests
// ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_settings_get_patch_and_validation() {
    let tmp = tempdir().unwrap();
    // Hold the process-wide home override for the whole test: get_settings()
    // resolves the global-default projects/skill dirs via home_dir(), so it
    // must not run concurrently with another test's with_home() override or it
    // reads an inconsistent home mid-assertion.
    let _guard = with_home(tmp.path().to_path_buf());
    // The valid PATCH below rebuilds the shared skill catalog via
    // set_skill_paths; hold the catalog test lock so it can't race
    // test_skills_frontmatter_and_directory_scanning's set+read.
    let _cat_guard = skill_resolution::with_skill_catalog_test_guard();
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let broadcaster = Broadcaster::new(32);
    let routes = SettingsRoutes::new(paths.clone(), broadcaster);

    // GET with no config file -> defaults
    let s = routes.get_settings().await;
    assert_eq!(s.last_mode_id, None);
    assert_eq!(s.default_projects_dir, Some(default_projects_dir()));
    assert_eq!(s.skill_paths, Some(default_skill_paths()));
    assert!(!s.home_dir.is_empty());
    // Sticky search-toggle prefs default to false when never set.
    assert_eq!(s.search_case_sensitive, Some(false));
    assert_eq!(s.search_regex, Some(false));
    assert_eq!(s.search_whole_word, Some(false));

    // PATCH validation: relative defaultProjectsDir rejected
    let err = routes
        .patch_settings(PatchSettingsBody {
            default_projects_dir: Some("relative/path".into()),
            skill_paths: None,
            theme_id: None,
            markdown_style: None,
            reset_markdown_style: None,
            search_case_sensitive: None,
            search_regex: None,
            search_whole_word: None,
            last_mode_id: None,
            default_channel_by_cli: None,
            file_scroll_map: None,
            compact_tool_blocks: None,
            enter_is_send_now: None,
            permissions: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.error_code(), "validation_error");
    assert!(matches!(
        err,
        SettingsRouteError::DefaultProjectsDirNotAbsolute
    ));

    // PATCH validation: relative skillPaths rejected
    let err = routes
        .patch_settings(PatchSettingsBody {
            default_projects_dir: None,
            skill_paths: Some(vec!["/valid/abs".into(), "relative/skill".into()]),
            theme_id: None,
            markdown_style: None,
            reset_markdown_style: None,
            search_case_sensitive: None,
            search_regex: None,
            search_whole_word: None,
            last_mode_id: None,
            default_channel_by_cli: None,
            file_scroll_map: None,
            compact_tool_blocks: None,
            enter_is_send_now: None,
            permissions: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.error_code(), "validation_error");
    assert!(matches!(err, SettingsRouteError::SkillPathsNotAbsolute));

    // Write initial config with transient main fields
    let cfg_path = paths.vst_home().join("config.json");
    tokio::fs::create_dir_all(paths.vst_home()).await.unwrap();
    tokio::fs::write(
        &cfg_path,
        serde_json::json!({
            "pid": 12345,
            "port": 9999,
            "cliToken": "cli-tok",
            "tauriToken": "tauri-tok",
            "browserEpoch": 3,
            "startedAt": "2026-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .await
    .unwrap();

    // PATCH with valid fields and deduplication in skillPaths, plus sticky
    // search-toggle prefs.
    let patch_res = routes
        .patch_settings(PatchSettingsBody {
            default_projects_dir: Some("/abs/projects".into()),
            skill_paths: Some(vec![
                "/path/one".into(),
                "/path/two".into(),
                "/path/one".into(),
            ]),
            theme_id: None,
            markdown_style: None,
            reset_markdown_style: None,
            search_case_sensitive: Some(true),
            search_regex: Some(true),
            search_whole_word: None,
            last_mode_id: Some("mode-x".into()),
            default_channel_by_cli: None,
            file_scroll_map: None,
            compact_tool_blocks: None,
            enter_is_send_now: None,
            permissions: None,
        })
        .await
        .unwrap();
    assert!(patch_res.ok);

    // Verify GET preserves main fields and applies updates
    let updated = routes.get_settings().await;
    assert_eq!(updated.default_projects_dir, Some("/abs/projects".into()));
    assert_eq!(
        updated.skill_paths,
        Some(vec!["/path/one".into(), "/path/two".into()])
    );
    assert_eq!(updated.last_mode_id, Some("mode-x".into()));
    assert_eq!(updated.pid, Some(12345));
    // Patched fields persist; the untouched one (wholeWord) stays default.
    assert_eq!(updated.search_case_sensitive, Some(true));
    assert_eq!(updated.search_regex, Some(true));
    assert_eq!(updated.search_whole_word, Some(false));
    assert_eq!(updated.port, Some(9999));
    assert_eq!(updated.cli_token, Some("cli-tok".into()));
    assert_eq!(updated.tauri_token, Some("tauri-tok".into()));
    assert_eq!(updated.browser_epoch, Some(3));
    assert_eq!(updated.started_at, Some("2026-01-01T00:00:00Z".into()));
    // theme/markdown not touched by this PATCH -> defaults
    assert_eq!(updated.theme_id, Some("vibestation-dark".into()));
    assert_eq!(updated.markdown_style, None);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = std::fs::metadata(&cfg_path).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Settings Theme / Markdown Tests
// ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_settings_theme_markdown_validation_and_broadcast() {
    let tmp = tempdir().unwrap();
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let broadcaster = Broadcaster::new(32);
    let mut rx = broadcaster.subscribe();
    let routes = SettingsRoutes::new(paths.clone(), broadcaster);

    // PATCH with a bad markdown_style shape (invalid color) -> validation_error
    let err = routes
        .patch_settings(PatchSettingsBody {
            default_projects_dir: None,
            skill_paths: None,
            theme_id: None,
            markdown_style: Some(MarkdownStyle {
                h1: None,
                h2: None,
                h3: None,
                h4: None,
                h5: None,
                h6: None,
                bold: None,
                italic: None,
                inline_code: None,
                code_block: None,
                code_font_family: None,
                blockquote: None,
                link: Some(vst_types::rest::settings::LinkStyle {
                    color: Some("not-a-color!!".into()),
                }),
            }),
            reset_markdown_style: None,
            search_case_sensitive: None,
            search_regex: None,
            search_whole_word: None,
            last_mode_id: None,
            default_channel_by_cli: None,
            file_scroll_map: None,
            compact_tool_blocks: None,
            enter_is_send_now: None,
            permissions: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.error_code(), "validation_error");
    assert!(matches!(err, SettingsRouteError::InvalidMarkdownStyle));

    // PATCH valid theme_id + markdown_style -> 200 + GET reflects it
    let style = MarkdownStyle {
        h1: Some(vst_types::rest::settings::HeadingStyle {
            size: Some("2.5em".into()),
            color: Some("#ff0000".into()),
            weight: Some(700),
        }),
        h2: None,
        h3: None,
        h4: None,
        h5: None,
        h6: None,
        bold: Some(vst_types::rest::settings::BoldStyle {
            weight: Some(800),
            color: Some("#00ff00".into()),
        }),
        italic: Some(vst_types::rest::settings::ItalicStyle {
            style: Some("oblique".into()),
            color: Some("blue".into()),
        }),
        inline_code: Some(vst_types::rest::settings::InlineCodeStyle {
            bg: Some("rgb(0,0,0)".into()),
            color: Some("#fff".into()),
        }),
        code_block: Some(vst_types::rest::settings::CodeBlockStyle {
            bg: Some("#111".into()),
            color: Some("#eee".into()),
            border: Some("#333".into()),
        }),
        code_font_family: Some("JetBrains Mono".into()),
        blockquote: Some(vst_types::rest::settings::BlockquoteStyle {
            border: Some("#999".into()),
            color: Some("gray".into()),
        }),
        link: Some(vst_types::rest::settings::LinkStyle {
            color: Some("#0af".into()),
        }),
    };
    let patch_res = routes
        .patch_settings(PatchSettingsBody {
            default_projects_dir: None,
            skill_paths: None,
            theme_id: Some("dracula".into()),
            markdown_style: Some(style.clone()),
            reset_markdown_style: None,
            search_case_sensitive: None,
            search_regex: None,
            search_whole_word: None,
            last_mode_id: None,
            default_channel_by_cli: None,
            file_scroll_map: None,
            compact_tool_blocks: None,
            enter_is_send_now: None,
            permissions: None,
        })
        .await
        .unwrap();
    assert!(patch_res.ok);

    let updated = routes.get_settings().await;
    assert_eq!(updated.theme_id, Some("dracula".into()));
    assert_eq!(updated.markdown_style, Some(style.clone()));

    // WS client receives settings:updated with only themeId/markdownStyle, never tokens
    let ev = rx.try_recv().unwrap();
    let msg = vst_ws::broadcaster::server_event_to_message(ev);
    match msg {
        ServerMessage::SettingsThemeUpdated {
            theme_id,
            markdown_style,
            ..
        } => {
            assert_eq!(theme_id, Some("dracula".into()));
            assert_eq!(markdown_style, Some(style));
        }
        other => panic!("expected settings:updated, got {:?}", other),
    }

    // resetMarkdownStyle: true clears a previously-set markdown_style
    let reset_res = routes
        .patch_settings(PatchSettingsBody {
            default_projects_dir: None,
            skill_paths: None,
            theme_id: None,
            markdown_style: None,
            reset_markdown_style: Some(true),
            search_case_sensitive: None,
            search_regex: None,
            search_whole_word: None,
            last_mode_id: None,
            default_channel_by_cli: None,
            file_scroll_map: None,
            compact_tool_blocks: None,
            enter_is_send_now: None,
            permissions: None,
        })
        .await
        .unwrap();
    assert!(reset_res.ok);

    let cleared = routes.get_settings().await;
    assert_eq!(cleared.theme_id, Some("dracula".into()));
    assert_eq!(cleared.markdown_style, None);

    // reset + same-request markdown_style re-sets it
    let re_set = MarkdownStyle {
        h1: Some(vst_types::rest::settings::HeadingStyle {
            size: Some("3em".into()),
            color: Some("#123456".into()),
            weight: None,
        }),
        h2: None,
        h3: None,
        h4: None,
        h5: None,
        h6: None,
        bold: None,
        italic: None,
        inline_code: None,
        code_block: None,
        code_font_family: None,
        blockquote: None,
        link: None,
    };
    let both_res = routes
        .patch_settings(PatchSettingsBody {
            default_projects_dir: None,
            skill_paths: None,
            theme_id: None,
            markdown_style: Some(re_set.clone()),
            reset_markdown_style: Some(true),
            search_case_sensitive: None,
            search_regex: None,
            search_whole_word: None,
            last_mode_id: None,
            default_channel_by_cli: None,
            file_scroll_map: None,
            compact_tool_blocks: None,
            enter_is_send_now: None,
            permissions: None,
        })
        .await
        .unwrap();
    assert!(both_res.ok);
    let after_both = routes.get_settings().await;
    assert_eq!(after_both.markdown_style, Some(re_set));
}

/// A `PatchSettingsBody` with every non-channel field `None`, so the
/// default-channel tests can focus on just that field.
fn baseline_patch() -> PatchSettingsBody {
    PatchSettingsBody {
        default_projects_dir: None,
        skill_paths: None,
        theme_id: None,
        markdown_style: None,
        reset_markdown_style: None,
        search_case_sensitive: None,
        search_regex: None,
        search_whole_word: None,
        last_mode_id: None,
        default_channel_by_cli: None,
        file_scroll_map: None,
        compact_tool_blocks: None,
        enter_is_send_now: None,
        permissions: None,
    }
}

#[tokio::test]
async fn file_scroll_map_defaults_persists_and_tolerates_bogus() {
    let tmp = tempdir().unwrap();
    let broadcaster = Broadcaster::new(16);
    let mut rx = broadcaster.subscribe();
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let routes = SettingsRoutes::new(paths.clone(), broadcaster);

    // GET /settings defaults fileScrollMap to "minimap"
    let s = routes.get_settings().await;
    assert_eq!(s.file_scroll_map, Some(FileScrollMap::Minimap));

    // PATCH { fileScrollMap: "marks" }
    let res = routes
        .patch_settings(PatchSettingsBody {
            file_scroll_map: Some(FileScrollMap::Marks),
            ..baseline_patch()
        })
        .await
        .unwrap();
    assert!(res.ok);

    let updated = routes.get_settings().await;
    assert_eq!(updated.file_scroll_map, Some(FileScrollMap::Marks));

    // Broadcast carries fileScrollMap
    let ev = rx.try_recv().unwrap();
    let msg = vst_ws::broadcaster::server_event_to_message(ev);
    match msg {
        vst_types::ws::ServerMessage::SettingsThemeUpdated {
            file_scroll_map, ..
        } => {
            assert_eq!(file_scroll_map, Some(FileScrollMap::Marks));
        }
        other => panic!("expected settings:updated, got {:?}", other),
    }

    // Stored "marks" survives a re-read
    let re_read = routes.get_settings().await;
    assert_eq!(re_read.file_scroll_map, Some(FileScrollMap::Marks));

    // A config.json holding "fileScrollMap": "bogus" reads as "minimap"
    let cfg_path = paths.vst_home().join("config.json");
    let mut raw: serde_json::Value =
        serde_json::from_str(&tokio::fs::read_to_string(&cfg_path).await.unwrap()).unwrap();
    raw["fileScrollMap"] = serde_json::json!("bogus");
    tokio::fs::write(&cfg_path, serde_json::to_string_pretty(&raw).unwrap())
        .await
        .unwrap();

    let bogus_read = routes.get_settings().await;
    assert_eq!(bogus_read.file_scroll_map, Some(FileScrollMap::Minimap));
}

#[tokio::test]
async fn compact_tool_blocks_persists() {
    let tmp = tempdir().unwrap();
    let broadcaster = Broadcaster::new(16);
    let mut rx = broadcaster.subscribe();
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let routes = SettingsRoutes::new(paths.clone(), broadcaster);

    let s = routes.get_settings().await;
    assert_eq!(s.compact_tool_blocks, Some(false));

    let res = routes
        .patch_settings(PatchSettingsBody {
            compact_tool_blocks: Some(true),
            ..baseline_patch()
        })
        .await
        .unwrap();
    assert!(res.ok);

    let updated = routes.get_settings().await;
    assert_eq!(updated.compact_tool_blocks, Some(true));

    let ev = rx.try_recv().unwrap();
    let msg = vst_ws::broadcaster::server_event_to_message(ev);
    match msg {
        vst_types::ws::ServerMessage::SettingsThemeUpdated {
            compact_tool_blocks,
            ..
        } => {
            assert_eq!(compact_tool_blocks, Some(true));
        }
        other => panic!("expected settings:updated, got {:?}", other),
    }

    let cfg_path = paths.vst_home().join("config.json");
    let raw: serde_json::Value =
        serde_json::from_str(&tokio::fs::read_to_string(&cfg_path).await.unwrap()).unwrap();
    assert_eq!(
        raw.get("compactToolBlocks").and_then(|v| v.as_bool()),
        Some(true)
    );
}

#[tokio::test]
async fn enter_is_send_now_defaults_persists_and_broadcasts() {
    let tmp = tempdir().unwrap();
    let broadcaster = Broadcaster::new(16);
    let mut rx = broadcaster.subscribe();
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let routes = SettingsRoutes::new(paths.clone(), broadcaster);

    // Defaults to false when never set, and the startup loader agrees.
    let s = routes.get_settings().await;
    assert_eq!(s.enter_is_send_now, Some(false));
    assert!(!vst_routes::settings::load_enter_is_send_now(&paths));

    let res = routes
        .patch_settings(PatchSettingsBody {
            enter_is_send_now: Some(true),
            ..baseline_patch()
        })
        .await
        .unwrap();
    assert!(res.ok);

    let updated = routes.get_settings().await;
    assert_eq!(updated.enter_is_send_now, Some(true));
    assert!(vst_routes::settings::load_enter_is_send_now(&paths));

    let ev = rx.try_recv().unwrap();
    let msg = vst_ws::broadcaster::server_event_to_message(ev);
    match msg {
        vst_types::ws::ServerMessage::SettingsThemeUpdated {
            enter_is_send_now, ..
        } => {
            assert_eq!(enter_is_send_now, Some(true));
        }
        other => panic!("expected settings:updated, got {:?}", other),
    }

    let cfg_path = paths.vst_home().join("config.json");
    let raw: serde_json::Value =
        serde_json::from_str(&tokio::fs::read_to_string(&cfg_path).await.unwrap()).unwrap();
    assert_eq!(
        raw.get("enterIsSendNow").and_then(|v| v.as_bool()),
        Some(true)
    );

    // Wire shape uses camelCase `enterIsSendNow` and defaults absent=false.
    let wire = serde_json::to_value(&updated).unwrap();
    assert_eq!(
        wire.get("enterIsSendNow").and_then(|v| v.as_bool()),
        Some(true)
    );
    let patch: PatchSettingsBody =
        serde_json::from_value(serde_json::json!({ "enterIsSendNow": true })).unwrap();
    assert_eq!(patch.enter_is_send_now, Some(true));
}

#[tokio::test]
async fn test_settings_default_channel_by_cli_merge_is_per_key() {
    // 6.T1 — per-key merge: PATCH {cursor: json} then PATCH {opencode: json}
    // must leave cursor's override intact (not a whole-map replace). (pi can't run
    // Rich Chat — a json override for it is rejected, so use opencode.)
    let tmp = tempdir().unwrap();
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let broadcaster = Broadcaster::new(32);
    let routes = SettingsRoutes::new(paths.clone(), broadcaster);

    routes
        .patch_settings(PatchSettingsBody {
            last_mode_id: None,
            default_channel_by_cli: Some(BTreeMap::from([(CliId::Cursor, Some(Channel::Json))])),
            ..baseline_patch()
        })
        .await
        .unwrap();
    routes
        .patch_settings(PatchSettingsBody {
            last_mode_id: None,
            default_channel_by_cli: Some(BTreeMap::from([(CliId::Opencode, Some(Channel::Json))])),
            ..baseline_patch()
        })
        .await
        .unwrap();

    let raw = std::fs::read_to_string(paths.vst_home().join("config.json")).unwrap();
    let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(v["defaultChannelByCli"]["cursor"], "json");
    assert_eq!(v["defaultChannelByCli"]["opencode"], "json");
}

#[tokio::test]
async fn test_settings_default_channel_by_cli_null_clears_one_key() {
    // 6.T5 — sending null for a CLI's key clears that override, leaving others.
    let tmp = tempdir().unwrap();
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let broadcaster = Broadcaster::new(32);
    let routes = SettingsRoutes::new(paths.clone(), broadcaster);

    routes
        .patch_settings(PatchSettingsBody {
            last_mode_id: None,
            default_channel_by_cli: Some(BTreeMap::from([
                (CliId::Cursor, Some(Channel::Json)),
                (CliId::Opencode, Some(Channel::Json)),
            ])),
            ..baseline_patch()
        })
        .await
        .unwrap();
    // Clear opencode with null.
    routes
        .patch_settings(PatchSettingsBody {
            last_mode_id: None,
            default_channel_by_cli: Some(BTreeMap::from([(CliId::Opencode, None)])),
            ..baseline_patch()
        })
        .await
        .unwrap();

    let raw = std::fs::read_to_string(paths.vst_home().join("config.json")).unwrap();
    let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(v["defaultChannelByCli"]["cursor"], "json"); // untouched
    assert!(v["defaultChannelByCli"].get("opencode").is_none()); // cleared
}

#[tokio::test]
async fn test_supported_clis_reflects_default_channel_override() {
    // 6.T3 — a just-set override is reflected by GET /supported-clis immediately
    // (no caching lag), via the actual PATCH -> GET round trip. Uses cursor
    // (default json) overridden to tmux — pi can't be overridden to json, and
    // pi already defaults to tmux, so cursor is the clean non-default case.
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let settings = SettingsRoutes::new(paths.clone(), Broadcaster::new(32));
    let store = StoreHandle::open(tmp.path().join("db.sqlite")).unwrap();
    let modes = ModeRoutes::new(store, Broadcaster::new(32)).with_paths(paths.clone());

    // No override yet -> cursor defaults to json, not overridden.
    let clis = modes.list_supported_clis().await;
    let cursor = clis.iter().find(|c| c.id == CliId::Cursor).unwrap();
    assert_eq!(cursor.default_channel, Channel::Json);
    assert!(!cursor.default_channel_overridden);

    // PATCH cursor -> tmux.
    settings
        .patch_settings(PatchSettingsBody {
            last_mode_id: None,
            default_channel_by_cli: Some(BTreeMap::from([(CliId::Cursor, Some(Channel::Tmux))])),
            ..baseline_patch()
        })
        .await
        .unwrap();

    // GET reflects the override immediately.
    let clis = modes.list_supported_clis().await;
    let cursor = clis.iter().find(|c| c.id == CliId::Cursor).unwrap();
    assert_eq!(cursor.default_channel, Channel::Tmux);
    assert!(cursor.default_channel_overridden);
}

#[tokio::test]
async fn test_supported_clis_redundant_override_is_not_reported_as_overridden() {
    // round-3 M1: `default_channel_overridden` must mean "the effective value
    // differs from the plugin's own default", not merely "a key exists" — a
    // PATCH that sets a CLI's override to the value the plugin already
    // defaults to (a no-op in effect) must report `false`, or the settings UI
    // mislabels which option is "(built-in)" and a subsequent user pick can
    // silently bounce back to the value they just chose away from.
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let settings = SettingsRoutes::new(paths.clone(), Broadcaster::new(32));
    let store = StoreHandle::open(tmp.path().join("db.sqlite")).unwrap();
    let modes = ModeRoutes::new(store, Broadcaster::new(32)).with_paths(paths.clone());

    // claude's plugin default is Json — override it to Json too (redundant).
    settings
        .patch_settings(PatchSettingsBody {
            last_mode_id: None,
            default_channel_by_cli: Some(BTreeMap::from([(CliId::Claude, Some(Channel::Json))])),
            ..baseline_patch()
        })
        .await
        .unwrap();

    let clis = modes.list_supported_clis().await;
    let claude = clis.iter().find(|c| c.id == CliId::Claude).unwrap();
    assert_eq!(claude.default_channel, Channel::Json);
    assert!(!claude.default_channel_overridden);
}

// ─────────────────────────────────────────────────────────────────────────────
// Skills Tests
// ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_skills_frontmatter_and_directory_scanning() {
    let valid_fm = "---\nname: my-skill\ndescription: \"Awesome skill\"\nargument-hint: [target]\n---\n# My Skill";
    let parsed = skill_resolution::parse_skill_frontmatter(valid_fm).unwrap();
    assert_eq!(parsed.get("name").map(String::as_str), Some("my-skill"));
    assert_eq!(
        parsed.get("description").map(String::as_str),
        Some("Awesome skill")
    );
    assert_eq!(
        parsed.get("argument-hint").map(String::as_str),
        Some("[target]")
    );

    // No frontmatter
    assert!(skill_resolution::parse_skill_frontmatter("# No FM").is_none());

    let tmp = tempdir().unwrap();
    let skill_dir = tmp.path().join("skills-dir");
    tokio::fs::create_dir_all(&skill_dir).await.unwrap();

    // Skill 1: valid
    let s1 = skill_dir.join("skill-one");
    tokio::fs::create_dir_all(&s1).await.unwrap();
    tokio::fs::write(
        s1.join("SKILL.md"),
        "---\nname: skill-one\ndescription: First\n---\nBody",
    )
    .await
    .unwrap();

    // Skill 2: missing name -> skipped
    let s2 = skill_dir.join("skill-two");
    tokio::fs::create_dir_all(&s2).await.unwrap();
    tokio::fs::write(s2.join("SKILL.md"), "---\ndescription: No Name\n---\nBody")
        .await
        .unwrap();

    // Skill 3: directory without SKILL.md -> ignored silently
    let s3 = skill_dir.join("not-a-skill");
    tokio::fs::create_dir_all(&s3).await.unwrap();

    let result = skill_resolution::scan_skill_directory(&skill_dir);
    assert_eq!(result.entries.len(), 1);
    assert_eq!(result.entries[0].name, "skill-one");
    assert_eq!(result.entries[0].description.as_deref(), Some("First"));
    assert_eq!(result.status.skill_count, 1);
    assert!(result.status.error.is_some()); // Skipped report

    // Non-existent directory returns missing: true, no 500
    let missing_dir = tmp.path().join("does-not-exist");
    let m_result = skill_resolution::scan_skill_directory(&missing_dir);
    assert!(m_result.entries.is_empty());
    assert!(m_result.status.missing);
    assert!(m_result.status.error.is_none());

    // SkillsRoutes reads the shared, singleton catalog — seed it here. The
    // catalog is process-global and PATCH /settings rebuilds it, so hold the
    // test lock for the whole set+read to avoid racing another test's
    // set_skill_paths.
    let _cat_guard = skill_resolution::with_skill_catalog_test_guard();
    skill_resolution::reset_skill_catalog_for_tests();
    skill_resolution::set_skill_paths(&[
        skill_dir.display().to_string(),
        missing_dir.display().to_string(),
    ])
    .await;
    let routes = SkillsRoutes::new();
    let res = routes.get_skills().await;
    assert_eq!(res.skills.len(), 1);
    assert_eq!(res.directories.len(), 2);
    skill_resolution::reset_skill_catalog_for_tests();
}

// ─────────────────────────────────────────────────────────────────────────────
// FS Tests
// ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_fs_check_and_complete() {
    let tmp = tempdir().unwrap();
    let repo_dir = tmp.path().join("repo");
    tokio::fs::create_dir_all(&repo_dir).await.unwrap();
    init_git_repo(&repo_dir);

    let non_git_dir = tmp.path().join("plain-dir");
    tokio::fs::create_dir_all(&non_git_dir).await.unwrap();

    let file_path = tmp.path().join("file.txt");
    tokio::fs::write(&file_path, "hello").await.unwrap();

    let routes = FsRoutes::new();

    // Validation: null byte
    let err = routes.check("/tmp/null\0byte").await.unwrap_err();
    assert_eq!(err.error_code(), "validation_error");
    assert!(matches!(err, FsRouteError::NullByte));

    // Validation: relative path
    let err = routes.check("relative/path").await.unwrap_err();
    assert!(matches!(err, FsRouteError::NotAbsolute(_)));

    // Non-existent path -> exists: false
    let check_missing = routes
        .check(&tmp.path().join("nope").to_string_lossy())
        .await
        .unwrap();
    assert!(!check_missing.exists);
    assert!(!check_missing.is_directory);
    assert!(!check_missing.is_git);
    assert!(check_missing.has_commits.is_none());

    // File path -> exists: true, is_directory: false
    let check_file = routes.check(&file_path.to_string_lossy()).await.unwrap();
    assert!(check_file.exists);
    assert!(!check_file.is_directory);
    assert!(!check_file.is_git);
    assert!(check_file.has_commits.is_none());

    // Plain dir -> is_directory: true, is_git: false
    let check_plain = routes.check(&non_git_dir.to_string_lossy()).await.unwrap();
    assert!(check_plain.exists);
    assert!(check_plain.is_directory);
    assert!(!check_plain.is_git);
    assert!(check_plain.has_commits.is_none());

    // Git repo -> is_git: true, has_commits: Some(true)
    let check_git = routes.check(&repo_dir.to_string_lossy()).await.unwrap();
    assert!(check_git.exists);
    assert!(check_git.is_directory);
    assert!(check_git.is_git);
    assert_eq!(check_git.has_commits, Some(true));

    // Complete: test directory listing & prefix matching
    let browse_dir = tmp.path().join("browse");
    tokio::fs::create_dir_all(&browse_dir).await.unwrap();
    tokio::fs::create_dir_all(browse_dir.join("alpha"))
        .await
        .unwrap();
    tokio::fs::create_dir_all(browse_dir.join("alpine"))
        .await
        .unwrap();
    tokio::fs::create_dir_all(browse_dir.join("beta"))
        .await
        .unwrap();
    tokio::fs::write(browse_dir.join("file_not_dir.txt"), "x")
        .await
        .unwrap();

    // Ends with slash -> list children of browse_dir
    let comp_all = routes
        .complete(&format!("{}/", browse_dir.to_string_lossy()))
        .await
        .unwrap();
    assert_eq!(comp_all.entries.len(), 3);
    assert_eq!(comp_all.entries[0].name, "alpha");
    assert_eq!(comp_all.entries[1].name, "alpine");
    assert_eq!(comp_all.entries[2].name, "beta");
    assert!(!comp_all.truncated);

    // Prefix matching "alp" -> matches "alpha" and "alpine"
    let comp_prefix = routes
        .complete(&format!("{}/alp", browse_dir.to_string_lossy()))
        .await
        .unwrap();
    assert_eq!(comp_prefix.entries.len(), 2);
    assert_eq!(comp_prefix.entries[0].name, "alpha");
    assert_eq!(comp_prefix.entries[1].name, "alpine");

    // Tilde expansion test
    let expanded = expand_tilde("~/test");
    assert!(!expanded.to_string_lossy().starts_with('~'));
}

// ─────────────────────────────────────────────────────────────────────────────
// Attachments Tests
// ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_attachments_upload_and_delete() {
    let tmp = tempdir().unwrap();
    let db_path = tmp.path().join("vibe-station.db");
    let store = StoreHandle::open(&db_path).unwrap();

    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let reg = AttachmentRegistry::new();
    let routes = AttachmentRoutes::new(store.clone(), paths.clone(), reg.clone());

    // Setup project and worktree
    let checkout = tmp.path().join("checkout");
    tokio::fs::create_dir_all(&checkout).await.unwrap();

    let agent_session = SessionRecord {
        id: "s-agent-1".into(),
        worktree_id: Some("wt-1".into()),
        home: vst_types::HomeId::Project("p-1".into()),
        is_main: true,
        sort_order: 1.0,
        r#type: SessionType::Agent,
        mode_id: Some("mode-1".into()),
        mode_icon: None,
        account_id: None,
        name: Some("Agent".into()),
        name_source: None,
        tmux_name: "tmux-1".into(),
        use_tmux: true,
        channel: Some(Channel::Tmux),
        pinned_at: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        draft_prompt: None,
        draft_config: None,
        initial_prompt: None,
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00Z".into(),
        },
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
    };

    let term_session = SessionRecord {
        id: "s-term-1".into(),
        worktree_id: Some("wt-1".into()),
        home: vst_types::HomeId::Project("p-1".into()),
        is_main: false,
        sort_order: 2.0,
        r#type: SessionType::Terminal,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: Some("Term".into()),
        name_source: None,
        tmux_name: "tmux-2".into(),
        use_tmux: true,
        channel: Some(Channel::Tmux),
        pinned_at: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        draft_prompt: None,
        draft_config: None,
        initial_prompt: None,
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00Z".into(),
        },
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
    };

    let worktree = WorktreeRecord {
        name_source: None,
        id: "wt-1".into(),
        name: None,
        branch: "main".into(),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "0000000".into(),
        created_at: "2026-01-01T00:00:00Z".into(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 1.0,
        terminal_seq: Some(1),
        agent_seq: Some(1),
        lsp_enabled: None,
        sessions: vec![agent_session.clone(), term_session.clone()],
        open_files: vec![],
    };

    let project = ProjectRecord {
        id: "p-1".into(),
        absolute_path: checkout.to_string_lossy().to_string(),
        prefix: "p1".into(),
        is_git: false,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![worktree],
        next_worktree_num: Some(2),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };

    store.add_project(project.clone()).await.unwrap();

    // 404 on missing session
    let err = routes
        .upload_attachments(
            "missing-s",
            vec![UploadPart {
                filename: "foo.txt".into(),
                content_type: None,
                data: b"data".to_vec(),
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AttachmentRouteError::SessionNotFound(_)));

    // 400 on terminal session
    let err = routes
        .upload_attachments(
            "s-term-1",
            vec![UploadPart {
                filename: "foo.txt".into(),
                content_type: None,
                data: b"data".to_vec(),
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AttachmentRouteError::NotAgentSession(_)));

    // 400 on empty parts
    let err = routes
        .upload_attachments("s-agent-1", vec![])
        .await
        .unwrap_err();
    assert!(matches!(err, AttachmentRouteError::NoFilesProvided));

    // Path traversal in filename is sanitized to its basename ("passwd")
    let traversal_res = routes
        .upload_attachments(
            "s-agent-1",
            vec![UploadPart {
                filename: "../../../etc/passwd".into(),
                content_type: None,
                data: b"hacked".to_vec(),
            }],
        )
        .await
        .unwrap();
    assert_eq!(traversal_res.attachments[0].name, "passwd");
    // After sanitize_filename, "../../../etc/passwd" returns "passwd" which is valid basename
    // But empty or "." or ".." is invalid:
    assert!(sanitize_filename("..").is_none());
    assert!(sanitize_filename("").is_none());
    assert!(sanitize_filename("foo\0bar").is_none());

    let err = routes
        .upload_attachments(
            "s-agent-1",
            vec![UploadPart {
                filename: "..".into(),
                content_type: None,
                data: b"data".to_vec(),
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AttachmentRouteError::InvalidFilename(_)));

    // 413 on file too large
    let err = routes
        .upload_attachments(
            "s-agent-1",
            vec![UploadPart {
                filename: "huge.bin".into(),
                content_type: None,
                data: vec![0u8; MAX_FILE_BYTES + 1],
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AttachmentRouteError::FileTooLarge(_)));

    // Successful upload
    let upload_res = routes
        .upload_attachments(
            "s-agent-1",
            vec![UploadPart {
                filename: "doc.pdf".into(),
                content_type: Some("application/pdf".into()),
                data: b"%PDF-test-data".to_vec(),
            }],
        )
        .await
        .unwrap();

    assert_eq!(upload_res.attachments.len(), 1);
    let att = &upload_res.attachments[0];
    assert_eq!(att.name, "doc.pdf");
    assert_eq!(att.mime, "application/pdf");
    assert_eq!(att.size, b"%PDF-test-data".len() as i64);

    // File exists on disk in session uploads
    let file_on_disk = PathBuf::from(&att.path);
    assert!(file_on_disk.exists());

    // Because session channel is Tmux (non-json), pending-upload ref file was staged
    let ref_file = pending_upload_ref_path(
        &paths,
        &project,
        Some(&project.worktrees[0]),
        "s-agent-1",
        &att.id,
        &att.name,
    );
    assert!(ref_file.exists());
    let ref_content = tokio::fs::read_to_string(&ref_file).await.unwrap();
    assert_eq!(ref_content, att.path);

    // DELETE attachment
    let del_res = routes
        .delete_attachment("s-agent-1", &att.id)
        .await
        .unwrap();
    assert!(del_res.ok);

    // Registry cleared, file removed, ref file removed
    assert!(!file_on_disk.exists());
    assert!(!ref_file.exists());
    assert!(reg.get_attachment("s-agent-1", &att.id).is_none());

    // DELETE on already deleted -> 404
    let err = routes
        .delete_attachment("s-agent-1", &att.id)
        .await
        .unwrap_err();
    assert!(matches!(err, AttachmentRouteError::UploadNotFound(_)));
}

#[tokio::test]
async fn test_supported_clis_install_hint_only_when_not_detected() {
    // R1F-02 — a missing CLI carries its install command from the hint table;
    // a detected CLI carries none.
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());
    let paths = Paths::with_home(tmp.path().join(".vibe-station"));
    let store = StoreHandle::open(tmp.path().join("db.sqlite")).unwrap();
    let modes = ModeRoutes::new(store, Broadcaster::new(32))
        .with_paths(paths)
        .with_binary_checker(|b| b == "claude");

    let clis = modes.list_supported_clis().await;
    let cursor = clis.iter().find(|c| c.id == CliId::Cursor).unwrap();
    assert!(!cursor.detected);
    let hint = cursor
        .install_hint
        .as_ref()
        .expect("missing CLI has a hint");
    assert!(hint.commands.iter().any(|c| !c.command.is_empty()));

    let claude = clis.iter().find(|c| c.id == CliId::Claude).unwrap();
    assert!(claude.detected);
    assert!(claude.install_hint.is_none());
}
