//! Usage merge tests: split out to keep `mod.rs` under the line limit.

use super::*;

// ------------------------------------------------------------------
// Usage merge (reviewer findings 1–3)
// ------------------------------------------------------------------

fn usage_event(kind: NormalizedEventKind, usage: UsageInfo) -> NormalizedEvent {
    let mut ev = NormalizedEvent::default();
    ev.kind = kind;
    ev.usage = Some(usage);
    ev
}

fn windowed_usage(total: i64, window: i64) -> UsageInfo {
    UsageInfo {
        total_tokens: total,
        context_window: Some(window),
        ..Default::default()
    }
}

/// Finding 1 — a mid-turn `UsageUpdate(used=12000, size=200000)` then an
/// end-of-turn `Result` whose total is accumulated across all API calls
/// in the turn (500k): the merge keeps the context fill (12000) and the
/// window (200000). Letting the breakdown's total win would render
/// "250%" on the status bar.
#[tokio::test]
async fn usage_merge_keeps_context_fill_and_window_over_inflated_total() {
    let s = session();
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Usage,
        windowed_usage(12_000, 200_000),
    ))
    .await;

    let mut result = usage_event(
        NormalizedEventKind::Result,
        UsageInfo {
            input_tokens: 400_000,
            output_tokens: 100_000,
            total_tokens: 500_000,
            ..Default::default()
        },
    );
    s.handle_event(&mut result).await;

    let st = s.0.state.lock().unwrap();
    let u = st.usage.clone().expect("usage recorded");
    assert_eq!(
        u.total_tokens, 12_000,
        "context fill wins over the accumulated end-of-turn total"
    );
    assert_eq!(u.context_window, Some(200_000), "window preserved");
    assert_eq!(
        u.input_tokens, 400_000,
        "breakdown copied from the end-of-turn usage"
    );
    assert_eq!(u.output_tokens, 100_000);
}

/// Finding 2 — the merged usage must be what gets persisted, so the
/// restart-durable meta rebuild (`build_meta_from_transcript`) sees the
/// context window after a restart.
#[tokio::test]
async fn usage_merge_is_persisted_so_meta_rebuild_keeps_window() {
    let s = session();
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Usage,
        windowed_usage(12_000, 200_000),
    ))
    .await;
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Result,
        UsageInfo {
            total_tokens: 500_000,
            ..Default::default()
        },
    ))
    .await;

    let events = s.read_transcript();
    let meta = build_meta_from_transcript(
        &MetaOptions {
            session_id: "s1".into(),
            cli: "claude".into(),
            mode_id: None,
            mode_name: None,
            model_override: None,
            cwd: None,
            model_overridden: false,
            requested_model: None,
        },
        &events,
    );
    let u = meta.usage.expect("meta carries usage");
    assert_eq!(
        u.total_tokens, 12_000,
        "context fill survives the restart rebuild"
    );
    assert_eq!(
        u.context_window,
        Some(200_000),
        "window survives the restart rebuild"
    );
}

/// Finding 3 — a mid-turn window snapshot with `used == 0` is not a
/// slash-command zero; it must pass the `has_real_usage` gate and merge.
#[tokio::test]
async fn zero_token_usage_with_window_passes_gate_and_merges() {
    assert!(events::has_real_usage(
        Some(windowed_usage(0, 200_000)).as_ref()
    ));
    assert!(!events::has_real_usage(
        Some(UsageInfo {
            total_tokens: 0,
            context_window: None,
            ..Default::default()
        })
        .as_ref()
    ));

    let s = session();
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Usage,
        windowed_usage(0, 200_000),
    ))
    .await;
    let st = s.0.state.lock().unwrap();
    assert_eq!(
        st.usage.as_ref().and_then(|u| u.context_window),
        Some(200_000),
        "window-only snapshot must be recorded, not dropped"
    );
}

// ------------------------------------------------------------------
// Model change forgets the old model's window
// ------------------------------------------------------------------

fn stored_window(s: &JsonAgentSession) -> Option<i64> {
    s.0.state
        .lock()
        .unwrap()
        .usage
        .as_ref()
        .and_then(|u| u.context_window)
}

fn stored_total(s: &JsonAgentSession) -> i64 {
    s.0.state
        .lock()
        .unwrap()
        .usage
        .as_ref()
        .map(|u| u.total_tokens)
        .unwrap_or_default()
}

/// A different model clears the window (the new model's may differ) but
/// keeps the token count; re-selecting the same model keeps the window.
#[tokio::test]
async fn set_model_change_clears_window_keeps_tokens() {
    let s = session();
    s.set_model(Some("sonnet[1m]".into()), None).await;
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Usage,
        windowed_usage(12_000, 1_000_000),
    ))
    .await;

    s.set_model(Some("sonnet[1m]".into()), None).await;
    assert_eq!(stored_window(&s), Some(1_000_000), "same model keeps it");

    s.set_model(Some("sonnet".into()), None).await;
    assert_eq!(stored_window(&s), None, "old window forgotten");
    assert_eq!(stored_total(&s), 12_000, "token count kept");
}

/// After the clear, a window-less end-of-turn usage must not resurrect the
/// old model's 1M window.
#[tokio::test]
async fn window_less_usage_after_model_change_stays_unknown() {
    let s = session();
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Usage,
        windowed_usage(12_000, 1_000_000),
    ))
    .await;
    s.set_model(Some("sonnet".into()), None).await;

    s.handle_event(&mut usage_event(
        NormalizedEventKind::Result,
        UsageInfo {
            input_tokens: 3_000,
            output_tokens: 500,
            total_tokens: 3_500,
            ..Default::default()
        },
    ))
    .await;
    assert_eq!(stored_window(&s), None, "old 1M window does not come back");
}

/// A new reported window replaces the stored one, also when it shrinks.
#[tokio::test]
async fn new_window_replaces_stored_one_even_when_smaller() {
    let s = session();
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Usage,
        windowed_usage(12_000, 1_000_000),
    ))
    .await;
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Usage,
        windowed_usage(13_000, 400_000),
    ))
    .await;
    assert_eq!(stored_window(&s), Some(400_000));
    assert_eq!(stored_total(&s), 13_000);
}

/// An adapter `usage_update` as it arrives on the wire, through the normalizer
/// and the Claude enrich hook.
fn claude_usage_update(used: u64, window: serde_json::Value) -> NormalizedEvent {
    let update = serde_json::from_value(serde_json::json!({
        "sessionUpdate": "usage_update", "used": used, "size": 1_000_000,
        "_meta": { "_claude/contextWindow": window }
    }))
    .expect("usage update");
    let hook = crate::claude_tasks::claude_enrich_hook();
    crate::normalize::normalize_session_update(
        &update,
        "acp",
        vst_types::NormalizedEventProvider::Claude,
        Some(hook.as_ref()),
    )
    .expect("event")
}

/// The applied window replaces `size`; a later corrected update of the same
/// fill keeps the recorded breakdown; an unknown window is never the total of
/// all calls of the turn.
#[tokio::test]
async fn usage_merge_applies_the_claude_window_and_keeps_the_breakdown() {
    let s = session();
    s.handle_event(&mut claude_usage_update(12_000, serde_json::Value::Null))
        .await;
    s.handle_event(&mut usage_event(
        NormalizedEventKind::Result,
        UsageInfo {
            input_tokens: 400_000,
            total_tokens: 500_000,
            ..Default::default()
        },
    ))
    .await;
    s.handle_event(&mut claude_usage_update(12_000, serde_json::json!(400_000)))
        .await;

    let st = s.0.state.lock().unwrap();
    let u = st.usage.clone().expect("usage recorded");
    assert_eq!(u.total_tokens, 12_000);
    assert_eq!(u.context_window, Some(400_000));
    assert_eq!(u.input_tokens, 400_000);
}

/// The real end of an ACP turn: snapshot, then the accumulated totals as a
/// `Usage` event, then the same figures as `Result`. The fill survives both,
/// with a known and with an unknown window.
#[tokio::test]
async fn usage_merge_end_of_turn_usage_event_does_not_replace_the_fill() {
    for window in [Some(400_000), None] {
        let s = session();
        s.handle_event(&mut claude_usage_update(50_000, serde_json::json!(window)))
            .await;
        let totals = UsageInfo {
            input_tokens: 400_000,
            output_tokens: 100_000,
            total_tokens: 500_000,
            ..Default::default()
        };
        for kind in [NormalizedEventKind::Usage, NormalizedEventKind::Result] {
            s.handle_event(&mut usage_event(kind, totals.clone())).await;
        }

        let st = s.0.state.lock().unwrap();
        let u = st.usage.clone().expect("usage recorded");
        assert_eq!(u.total_tokens, 50_000);
        assert_eq!(u.context_window, window);
        assert_eq!(u.output_tokens, 100_000);
    }
}
