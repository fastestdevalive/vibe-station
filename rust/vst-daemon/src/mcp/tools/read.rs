//! The list tools and the waiting-agents view.

use serde_json::{json, Value};
use vst_mcp::tools::{ListAgentsArgs, ListWorktreesArgs};
use vst_routes::sessions::mcp_gate::{self, McpCaller, Target};
use vst_types::rest::mcp::McpWaitingAgent;
use vst_types::{CliId, PermissionLevel};

use super::{Ctx, Outcome};

pub(super) const NO_PROJECT: &str = "No project with that id.";
pub(super) const NO_VIBE: &str = "No Vibe with that id.";
pub(super) const NO_WORKTREE: &str = "No worktree with that id.";

pub(super) async fn list_projects(ctx: &Ctx) -> Outcome {
    let projects: Vec<Value> = ctx
        .deps
        .projects
        .list_projects()
        .await
        .into_iter()
        .filter(|p| !p.hidden)
        .map(|p| json!({ "id": p.id, "name": p.name, "isGit": p.is_git }))
        .collect();
    Ok(Value::Array(projects))
}

pub(super) async fn list_vibes(ctx: &Ctx) -> Outcome {
    let vibes = ctx.deps.store.get_all_vibes().await;
    let vibes = vibes
        .into_iter()
        .map(|v| json!({ "id": v.id, "name": v.name, "defaultHarness": v.default_cli.as_str() }))
        .collect();
    Ok(Value::Array(vibes))
}

pub(super) async fn list_worktrees(ctx: &Ctx, args: ListWorktreesArgs) -> Outcome {
    // Ids an app may see, from the same filter the agent list uses.
    let visible: std::collections::HashSet<String> = ctx
        .deps
        .store
        .get_all_projects()
        .await
        .iter()
        .filter(|p| mcp_gate::project_visible(p))
        .filter(|p| args.project_id.as_ref().map_or(true, |id| *id == p.id))
        .flat_map(|p| {
            p.worktrees
                .iter()
                .filter(|w| mcp_gate::worktree_visible(w))
                .map(|w| w.id.clone())
        })
        .collect();
    let worktrees: Vec<Value> = ctx
        .deps
        .worktrees
        .list_worktrees(None)
        .await
        .map_err(|_| "Couldn't list worktrees.".to_string())?
        .into_iter()
        .filter(|w| visible.contains(&w.id))
        .map(|w| {
            json!({
                "id": w.id,
                "projectId": w.project_id,
                "name": w.name,
                "branch": w.branch,
                "baseBranch": w.base_branch,
            })
        })
        .collect();
    Ok(Value::Array(worktrees))
}

pub(super) async fn list_modes(ctx: &Ctx) -> Outcome {
    let modes: Vec<Value> = ctx
        .deps
        .modes
        .list_modes()
        .await
        .into_iter()
        .map(|m| {
            let mut mode = json!({ "id": m.id, "name": m.name, "harness": m.cli.as_str() });
            if let Some(model) = m.model {
                mode["model"] = Value::String(model);
            }
            mode
        })
        .collect();
    Ok(Value::Array(modes))
}

/// Why this app can't message the agent, or `None` when it can.
async fn why_not(ctx: &Ctx, caller: &McpCaller, t: &Target) -> Option<String> {
    mcp_gate::check_send(&ctx.deps.sessions, caller, t)
        .await
        .err()
}

pub(super) async fn list_agents(ctx: &Ctx, caller: &McpCaller, args: ListAgentsArgs) -> Outcome {
    let routes = &ctx.deps.sessions;
    let mut agents = Vec::new();
    for t in mcp_gate::visible_agents(routes).await {
        let (project_id, vibe_id) = (t.session.home.project_id(), t.session.home.vibe_id());
        let worktree_id = t.session.worktree_id.as_deref();
        let wanted = |filter: &Option<String>, id| filter.is_none() || filter.as_deref() == id;
        if !wanted(&args.project_id, project_id)
            || !wanted(&args.vibe_id, vibe_id)
            || !wanted(&args.worktree_id, worktree_id)
        {
            continue;
        }
        let permission = match mcp_gate::level(routes, &t).await {
            Some(PermissionLevel::Ask) => "ask",
            Some(_) => "auto_approve",
            None => "unknown",
        };
        let why_not = why_not(ctx, caller, &t).await;
        let mut agent = json!({
            "id": t.session.id,
            "name": t.name(),
            "projectId": project_id,
            "vibeId": vibe_id,
            "worktreeId": worktree_id,
            "harness": mcp_gate::harness(routes, &t).map_or("unknown", CliId::as_str),
            "state": t.session.lifecycle.state,
            "permission": permission,
            "waitingForApproval": mcp_gate::waiting_for_approval(routes, &t).await,
            "canMessage": why_not.is_none(),
        });
        // The project or worktree subfolder it works in.
        if !t.session.dir.is_empty() {
            agent["folder"] = Value::String(t.session.dir.clone());
        }
        if let Some(reason) = why_not {
            agent["whyNot"] = Value::String(reason);
        }
        agents.push(agent);
    }
    Ok(Value::Array(agents))
}

/// The agents this app started that are waiting for the user.
pub(super) async fn waiting_agents(ctx: &Ctx, client_id: &str) -> Vec<McpWaitingAgent> {
    let started = match ctx.deps.store.mcp_sessions_for(client_id).await {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!(error = %e, "couldn't read the agents an app started");
            return Vec::new();
        }
    };
    if started.is_empty() {
        return Vec::new();
    }
    let routes = &ctx.deps.sessions;
    let mut waiting = Vec::new();
    for t in mcp_gate::visible_agents(routes).await {
        if started.iter().any(|row| row.session_id == t.session.id)
            && mcp_gate::waiting_for_approval(routes, &t).await
        {
            waiting.push(McpWaitingAgent {
                session_id: t.session.id.clone(),
            });
        }
    }
    waiting
}
