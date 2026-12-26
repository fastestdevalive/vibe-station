//! Activity reporting for a Rich Chat session.
//!
//! Every in-band event that proves the agent is alive is reported to the
//! daemon-wide `ActivitySink` (throttling, persistence and broadcast live in
//! `vst-activity`). Carries the tool call and the first line of the agent's
//! latest message (see `last_line.rs`; never log it). A subagent's events count
//! as activity but never change the line.

use std::sync::Arc;

use vst_types::activity::{ActivitySink, ToolActivity};
use vst_types::{NormalizedEvent, NormalizedEventKind, Role};

use super::JsonAgentSession;
use crate::tool_activity::{refined_detail, tool_activity_from_event};

impl JsonAgentSession {
    /// Attach the activity sink (first call wins).
    pub fn attach_activity_sink(&self, sink: Arc<dyn ActivitySink>) {
        let _ = self.0.activity.set(sink);
    }

    /// The message streaming so far is over: without message ids, the next
    /// text starts a new one. Changes no line by itself.
    pub(super) fn break_line_message(&self) {
        self.0.state.lock().unwrap().line.break_message();
    }

    /// Report `ev` to the activity sink. Fire-and-forget; never blocks.
    pub(super) fn note_activity(&self, ev: &NormalizedEvent) {
        let Some(sink) = self.0.activity.get() else {
            return;
        };
        if ev.role == Some(Role::User) {
            return;
        }
        let (home, session_id, tool, line) = {
            let mut s = self.0.state.lock().unwrap();
            let mut tool: Option<ToolActivity> = None;
            let mut line: Option<String> = None;
            let own = ev.parent_tool_use_id.is_none();
            match ev.kind {
                NormalizedEventKind::Text => {
                    if own {
                        line = s.line.push(ev);
                    }
                }
                NormalizedEventKind::Thinking => {
                    if own {
                        s.line.break_message();
                    }
                }
                NormalizedEventKind::Result | NormalizedEventKind::Error => {}
                NormalizedEventKind::ToolUse => {
                    if own {
                        s.line.break_message();
                    }
                    if let Some(t) = tool_activity_from_event(ev) {
                        s.last_tool = Some((ev.tool_id.clone(), t.clone()));
                        tool = Some(t);
                    }
                }
                NormalizedEventKind::ToolResult => {
                    // ACP delivers the real arguments in a follow-up update:
                    // refine the detail of the tool call it belongs to.
                    if let (Some((id, cur)), Some(input)) = (&mut s.last_tool, &ev.tool_input) {
                        if id.is_some() && *id == ev.tool_id {
                            let detail = refined_detail(
                                &cur.name,
                                Some(input),
                                ev.tool_locations.as_deref().unwrap_or_default(),
                            );
                            if detail.is_some() && detail != cur.detail {
                                cur.detail = detail;
                                tool = Some(cur.clone());
                            }
                        }
                    }
                }
                _ => return,
            }
            (s.session.home.clone(), s.session.id.clone(), tool, line)
        };
        match (tool, line) {
            (Some(t), _) => sink.record_tool(&home, &session_id, t),
            (None, Some(l)) => sink.record_line(&home, &session_id, l),
            (None, None) => sink.record(&home, &session_id),
        }
    }
}
