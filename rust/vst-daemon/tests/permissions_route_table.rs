//! Every mutating daemon route that acts on an agent session must be decided.
//!
//! An Ask agent must not deliver input to, or launch, an Auto-approve agent
//! (docs/AGENT-PERMISSIONS.md, docs/SECURITY.md). The guard is applied per
//! handler, so a new route is silently unguarded unless someone decides. This
//! test reads every `.route("…", …)` registered under `vst-daemon/src`, picks
//! the mutating ones (POST/PUT/PATCH/DELETE) whose path has `/sessions/:id/` or
//! `terminal-deliveries`, and requires each to be in `DECISIONS` below.
//!
//! Adding a route? Decide: does it deliver input to a session, or launch/relaunch
//! one with input? Then guard it (`guard_agent_caller` or the launch clamp), add a
//! 403 case in `permissions_caller.rs`, and list it `Guarded`. Otherwise list it
//! `Exempt` with the reason.

use std::collections::BTreeSet;
use std::path::Path;

enum Decision {
    /// Checked against the caller; the test for it lives in `permissions_caller.rs`.
    Guarded(&'static str),
    /// Cannot deliver input or raise anyone's level.
    Exempt(&'static str),
}
use Decision::{Exempt, Guarded};

const DECISIONS: &[(&str, Decision)] = &[
    // ── Delivers input / launches with input ────────────────────────────────
    ("/sessions/:id/start", Guarded("launch clamp: validate_new_launch_permissions")),
    ("/sessions/:id/send", Guarded("send_session_with_caller")),
    ("/sessions/:id/chat", Guarded("chat_session_outcome_with_caller")),
    ("/sessions/:id/reset", Guarded("guard_agent_caller + replacement level in reset_session_with_caller")),
    ("/sessions/:id/handoff", Guarded("guard_agent_caller")),
    ("/sessions/:id/chat/promote-notice", Guarded("guard_agent_caller: fires a pending notice turn")),
    ("/sessions/:id/chat/queue/:turnId/edit", Guarded("guard_agent_caller")),
    ("/sessions/:id/chat/queue/:turnId/resubmit", Guarded("guard_agent_caller")),
    ("/sessions/:id/chat/queue/:turnId/promote", Guarded("guard_agent_caller")),
    ("/sessions/:id/schedule", Guarded("guard_agent_caller")),
    ("/sessions/:id/schedule/:msgId/edit", Guarded("guard_agent_caller: can pull a send forward")),
    ("/sessions/:id/schedule/:msgId/retry", Guarded("guard_agent_caller")),
    ("/sessions/:id/schedule/:msgId/send-now", Guarded("guard_agent_caller")),
    ("/worktrees/:id/terminal-deliveries", Guarded("guard_agent_caller on body.sessionId")),
    ("/projects/:id/terminal-deliveries", Guarded("guard_agent_caller on body.sessionId")),
    // ── Permission changes: refused for any agent caller inside the route ──
    ("/sessions/:id/permissions", Guarded("patch_session_permissions: agent callers cannot lower")),
    ("/sessions/:id/permissions/requests/:requestId/answer", Guarded("answer_session_permission: agent callers refused")),
    ("/sessions/:id/permissions/restart", Guarded("restart_terminal_permissions: agent callers refused")),
    ("/sessions/:id/permissions/allowed/:kind", Exempt("removing an allowed kind only makes the session stricter")),
    // ── User only: refused for any agent caller (vst-routes tests) ─────────
    ("/sessions/:id/fork", Guarded("history_target: agent callers refused")),
    ("/sessions/:id/revert", Guarded("history_target: agent callers refused")),
    ("/sessions/:id/revert/undo", Guarded("history_target: agent callers refused")),
    // ── Cannot deliver input or raise a level ───────────────────────────────
    ("/sessions/:id/draft", Exempt("edits a draft; nothing runs until /start, which is guarded")),
    ("/sessions/:id/pin", Exempt("metadata")),
    ("/sessions/:id/rename", Exempt("metadata")),
    ("/sessions/:id/reorder", Exempt("metadata")),
    ("/sessions/:id/delink", Exempt("metadata")),
    ("/sessions/:id/parent", Guarded("guard_agent_caller on non-null parentSessionId: child name appears in parent wake-up; clearing stays exempt")),
    ("/sessions/:id/viewed", Exempt("metadata: stamps lastViewedAt")),
    ("/sessions/:id/mode", Guarded("guard_agent_caller: mode instructions are launch input")),
    ("/sessions/:id/undone", Exempt("like resume: relaunches at the session's own level with no new input")),
    ("/vibes/:id/terminal-deliveries", Exempt("always 400: comments are not supported for Vibes, nothing is delivered")),
    ("/sessions/:id/done", Exempt("ends a session; delivers nothing")),
    ("/sessions/:id/resume", Exempt("relaunches at the session's own level with no new input; refuses an Ask the harness cannot honour")),
    ("/sessions/:id/reset/cancel", Exempt("cancels an in-flight reset")),
    ("/sessions/:id/channel", Exempt("relaunch at the session's own level with no new input; validate_relaunch_permissions")),
    ("/sessions/:id/chat/model", Exempt("changes the model; delivers nothing")),
    ("/sessions/:id/chat/dismiss-notice", Exempt("drops a pending notice")),
    ("/sessions/:id/chat/stop", Exempt("stops a turn")),
    ("/sessions/:id/chat/stop/:turnId", Exempt("stops a turn")),
    ("/sessions/:id/chat/queue/:turnId", Exempt("DELETE: cancels a queued turn")),
    ("/sessions/:id/chat/turns/:turn_id/restore-comments", Exempt("makes sent comments drafts again; sends nothing")),
    ("/sessions/:id/schedule/:msgId", Exempt("DELETE: cancels a scheduled send")),
    ("/sessions/:id/schedule/:msgId/dismiss", Exempt("clears a finished row")),
    ("/sessions/:id/attachments", Exempt("stores a file; nothing is delivered")),
    ("/sessions/:id/attachments/:uploadId", Exempt("deletes a stored file")),
    ("/sessions/:id/self-name", Exempt("a session names itself")),
    ("/terminal-deliveries/:id", Exempt("DELETE: cancels a delivery job")),
    ("/auth/sessions/:id/revoke", Exempt("auth sessions, not agent sessions")),
];

/// Every `.route("path", handlers…)` under `src/` whose handlers include a
/// mutating method, as `path`.
fn mutating_routes(dir: &Path, out: &mut BTreeSet<String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            mutating_routes(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            collect(&std::fs::read_to_string(&path).unwrap(), out);
        }
    }
}

fn collect(src: &str, out: &mut BTreeSet<String>) {
    let mut rest = src;
    while let Some(i) = rest.find(".route(") {
        rest = &rest[i + ".route(".len()..];
        let trimmed = rest.trim_start();
        let Some(after_quote) = trimmed.strip_prefix('"') else {
            continue;
        };
        let Some(end) = after_quote.find('"') else {
            continue;
        };
        let route_path = &after_quote[..end];
        // The handlers run to the `)` that closes `.route(`.
        let mut depth = 1;
        let mut handlers = "";
        for (j, c) in rest.char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        handlers = &rest[..j];
                        break;
                    }
                }
                _ => {}
            }
        }
        let mutating = ["post(", "put(", "patch(", "delete("]
            .iter()
            .any(|m| handlers.contains(m));
        let session_scoped =
            route_path.contains("/sessions/:id/") || route_path.contains("terminal-deliveries");
        if mutating && session_scoped {
            out.insert(route_path.to_string());
        }
    }
}

#[test]
fn every_mutating_session_route_has_a_permission_decision() {
    let mut routes = BTreeSet::new();
    mutating_routes(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut routes,
    );
    assert!(
        routes.len() > 20,
        "route scan found only {} routes: the parser no longer matches how routes are written",
        routes.len()
    );

    let decided: BTreeSet<&str> = DECISIONS.iter().map(|(p, _)| *p).collect();
    let undecided: Vec<&String> = routes
        .iter()
        .filter(|r| !decided.contains(r.as_str()))
        .collect();
    assert!(
        undecided.is_empty(),
        "New mutating route(s) with no agent-permission decision: {undecided:?}.\n\
         Decide whether the route delivers input to (or launches) a session. If so, guard it \
         (`guard_agent_caller` / the launch clamp), add a 403 case to permissions_caller.rs and \
         list it `Guarded`; otherwise list it `Exempt` with a reason, in \
         rust/vst-daemon/tests/permissions_route_table.rs."
    );
    let stale: Vec<&&str> = decided.iter().filter(|p| !routes.contains(**p)).collect();
    assert!(
        stale.is_empty(),
        "DECISIONS lists route(s) that no longer exist: {stale:?}. Remove them."
    );
}

#[test]
fn decisions_carry_a_reason() {
    for (path, d) in DECISIONS {
        let (Guarded(r) | Exempt(r)) = d;
        assert!(!r.is_empty(), "{path} needs a reason");
    }
}
