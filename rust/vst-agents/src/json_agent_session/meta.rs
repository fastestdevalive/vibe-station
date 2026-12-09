//! JsonAgentSession meta assembly — ports the no-live-session meta rebuild free
//! functions of `jsonAgent.ts` (`buildMetaFromTranscript`,
//! `buildMetaFromStoreMeta`, `assembleMeta`) plus the `hasRealUsage` gate.
//!
//! These are PURE functions (no live session state) used by the restart-durable
//! meta path (Decision 8, R2.6). The live `JsonAgentSession::get_meta` (which
//! uses `merge_with_skill_catalog` against live commands) lives in `mod.rs`.

use vst_store::transcript::TranscriptMeta;
use vst_types::{Channel, NormalizedEvent, NormalizedEventKind, SessionMeta, TurnState, UsageInfo};

use crate::skill_resolution::{cli_supports_skill_directive, merge_with_skill_catalog};

/// Options shared by the meta assembly functions.
#[derive(Clone, Debug)]
pub struct MetaOptions {
    pub session_id: String,
    pub cli: String,
    pub mode_id: Option<String>,
    pub mode_name: Option<String>,
    pub model_override: Option<String>,
    pub cwd: Option<String>,
    /// True when the session's model was explicitly overridden by the user (i.e.
    /// `SessionRecord.model_override` is Some). Used to render the mode label
    /// differently in the status bar.
    pub model_overridden: bool,
    /// The model the session's next turn requests: the override, else the
    /// mode's model. `None` = unknown (a stored usage window is then kept).
    pub requested_model: Option<String>,
}

/// True when a usage event reflects a real model call. A claude slash command
/// (/model, /cost, …) completes a turn without hitting the API and reports
/// `totalTokens: 0`; treating that as authoritative would clobber the running
/// token count with zero. Gate all `usage` writes through this.
pub fn has_real_usage(usage: &Option<UsageInfo>) -> bool {
    matches!(usage, Some(u) if u.total_tokens > 0 || u.context_window.is_some())
}

/// Usage rebuilt from the transcript after a model switch: `set_model` clears
/// the window only in memory, so the last stored row still carries the old
/// model's window. Drop it when the row names a model (`usage.model` is the
/// turn's requested model) other than `requested`; an unnamed row keeps it.
pub fn forget_window_of_other_model(usage: &mut Option<UsageInfo>, requested: Option<&str>) {
    if let (Some(u), Some(req)) = (usage.as_mut(), requested) {
        if !u.model.is_empty() && u.model != req {
            u.context_window = None;
        }
    }
}

/// Rebuild a `SessionMeta` from a full transcript (Decision 8 meta durability).
/// `modelOverride` wins over the transcript's observed model.
pub fn build_meta_from_transcript(opts: &MetaOptions, events: &[NormalizedEvent]) -> SessionMeta {
    let mut model = opts.model_override.clone();
    let mut usage: Option<UsageInfo> = None;
    let mut commands: Option<Vec<vst_types::Command>> = None;
    let mut plan: Option<vst_types::SessionPlan> = None;
    let mut counted_turns: std::collections::HashSet<String> = Default::default();
    for ev in events {
        if let Some(p) = plan.as_mut() {
            if vst_types::plan_turn_counts(ev)
                && counted_turns.insert(ev.turn_id.clone().unwrap_or_else(|| ev.id.clone()))
            {
                p.turns_since_plan = p.turns_since_plan.saturating_add(1);
            }
        }
        if ev.kind == NormalizedEventKind::SessionBreak {
            // No plan across a reset / account switch.
            plan = None;
        } else if let Some(projected) = vst_types::plan_projection(ev) {
            plan = projected;
            counted_turns.clear();
        }
        if let Some(m) = &ev.model {
            model = Some(m.clone());
        }
        if has_real_usage(&ev.usage) {
            usage = ev.usage.clone();
        }
        if ev.kind == NormalizedEventKind::CommandsUpdate {
            if let Some(c) = &ev.commands {
                commands = Some(c.clone());
            }
        }
    }
    assemble_meta(
        opts,
        &TranscriptMeta {
            model,
            usage,
            commands,
            plan,
        },
    )
}

/// Assemble a `SessionMeta` from a bounded `TranscriptMeta` (last model + last
/// real usage), for the restart-durable no-live-session path (R2.6).
pub fn build_meta_from_store_meta(opts: &MetaOptions, meta: &TranscriptMeta) -> SessionMeta {
    assemble_meta(opts, meta)
}

/// Shared idle-meta assembly: apply the model override, then build the record.
pub fn assemble_meta(opts: &MetaOptions, found: &TranscriptMeta) -> SessionMeta {
    let model = opts.model_override.clone().or_else(|| found.model.clone());
    let commands = merge_with_skill_catalog(
        found.commands.as_deref(),
        cli_supports_skill_directive(&opts.cli),
    );
    SessionMeta {
        session_id: opts.session_id.clone(),
        channel: Channel::Json,
        mode_id: opts.mode_id.clone(),
        mode_name: opts.mode_name.clone(),
        cli: opts.cli.clone(),
        model,
        turn_state: TurnState::Idle,
        queue_depth: 0,
        queued_turn_ids: Vec::new(),
        editing_turn_ids: Vec::new(),
        queued_turns: Vec::new(),
        usage: {
            let mut usage = found.usage.clone();
            forget_window_of_other_model(&mut usage, opts.requested_model.as_deref());
            usage
        },
        cwd: opts.cwd.clone(),
        can_steer: None,
        commands,
        notice_slot: None,
        active_turn_id: None,
        model_overridden: if opts.model_overridden {
            Some(true)
        } else {
            None
        },
        scheduled_sends: None,
        scheduled_turn_ids: None,
        scheduled_failed: None,
        plan: found.plan.clone(),
        revert: None,
        chat_memory: None,
    }
}
