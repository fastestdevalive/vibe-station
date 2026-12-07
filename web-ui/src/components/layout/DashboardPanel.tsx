import { useCallback, useEffect, useMemo, useState } from "react";
import { Columns3, LayoutList } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { ApiInstance } from "@/api";
import { useSubscription } from "@/hooks/useSubscription";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { worktreePrStatus } from "@/lib/statusColor";
import { useDashboardGrouping } from "@/hooks/useDashboardGrouping";
import { DashboardGroupingToggle } from "@/components/dashboard/DashboardGroupingToggle";
import { DashboardSkeleton } from "@/components/dashboard/DashboardSkeleton";
import { WorktreeDashboardBody } from "@/components/dashboard/WorktreeDashboardBody";
import { AgentsDashboardBody } from "@/components/dashboard/AgentsDashboardBody";
import { CollapseAllButtons } from "@/components/dashboard/CollapseAllButtons";
import { useDashboardViewState } from "@/components/dashboard/useDashboardViewState";
import { DashboardProjectsSection } from "@/components/dashboard/DashboardProjectsSection";
import { DashboardPrefsToast } from "@/components/dashboard/DashboardPrefsToast";
import { buildWorktreeCards } from "@/lib/worktreeCards";

interface DashboardPanelProps {
  api: ApiInstance;
  /** When set, restrict the dashboard to exactly this one project (the
   *  `/project/:id` single-project view). Undefined renders the full
   *  multi-project dashboard. */
  projectFilter?: string;
}

export function DashboardPanel({ api, projectFilter }: DashboardPanelProps) {
  const navigate = useNavigate();
  const dashboardGrouping = useDashboardGrouping();

  // ── Header indicators ───────────────────────────────────────────────────────
  const [tunnelEnabled, setTunnelEnabled] = useState(false);

  const fetchHeaderStats = useCallback(async () => {
    // No `binary` option: this polls every 30s, so it must not probe cloudflared.
    const tunnelState = await api.getTunnelStatus().catch(() => null);
    if (tunnelState) {
      // A persisted `enabled:true` with no URL means no tunnel is running
      // (e.g. cloudflared is not installed) — the header must not claim one is.
      setTunnelEnabled(tunnelState.enabled && !!tunnelState.tunnelUrl);
    }
  }, [api]);

  useEffect(() => {
    void fetchHeaderStats();
    const id = setInterval(() => { void fetchHeaderStats(); }, 30_000);
    return () => clearInterval(id);
  }, [fetchHeaderStats]);

  // Server data + live state both come from central stores — see useServerSync
  // (mounted in Workspace) for the fetch + WS event reducers.
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const isMobile = useIsMobile();

  const { dashboardView, setDashboardView, showFinished, setShowFinished } = useDashboardViewState();

  const sessionIdKey = useMemo(
    () => sessions.map((s) => s.id).sort().join(","),
    [sessions],
  );
  useSubscription(sessionIdKey ? sessionIdKey.split(",").filter(Boolean) : [], api);

  const prErrorWorktreeCount = useMemo(() => {
    const affected = new Set<string>();
    for (const wt of worktrees) {
      if (projectFilter != null && wt.projectId !== projectFilter) continue;
      if (projects.find((p) => p.id === wt.projectId)?.hidden) continue;
      const sessionsForWt = sessions.filter((s) => s.worktreeId === wt.id);
      const prStatus = worktreePrStatus(sessionsForWt, wt.branch);
      const kind = prStatus?.errorKind;
      if (kind === "auth" || kind === "no_credentials" || kind === "not_found") {
        affected.add(wt.id);
      }
    }
    return affected.size;
  }, [worktrees, sessions, projectFilter, projects]);

  const scopeIds = useMemo(
    () =>
      buildWorktreeCards({
        projects,
        worktrees,
        sessions,
        sessionStates,
        projectFilter,
        includeProjectCards: false,
      })
        .map((c) => c.worktree?.id)
        .filter((id): id is string => Boolean(id)),
    [projects, worktrees, sessions, sessionStates, projectFilter],
  );

  const worktreesView =
    dashboardGrouping.grouping === "worktrees" && dashboardGrouping.status === "ready";

  const toggleViewLabel =
    dashboardView === "list" ? "Switch to kanban layout" : "Switch to list layout";

  return (
    <div className="dashboard-panel">
      <div
        className={`dashboard-panel__inner${dashboardView === "kanban" ? " dashboard-panel__inner--kanban" : ""}`}
      >
        <div className="dashboard-header">
          <div className="dashboard-header__wordmark">vibe-station</div>
          {prErrorWorktreeCount > 0 ? (
            <button
              type="button"
              className="dashboard-pr-error-chip"
              onClick={() => navigate("/settings/doctor")}
              title="PR status unavailable — click to open Doctor"
            >
              ⚠ PR status unavailable ({prErrorWorktreeCount} worktree{prErrorWorktreeCount !== 1 ? "s" : ""})
            </button>
          ) : null}
          <span
            style={{
              fontSize: "var(--font-size-xs)",
              color: "var(--fg-muted)",
              cursor: "pointer",
            }}
            onClick={() => navigate("/settings")}
          >
            · {tunnelEnabled ? "◎ tunnel on" : "○ tunnel off"}
          </span>
          <div className="dashboard-header__actions">
            {dashboardGrouping.status !== "unsupported" ? (
              <DashboardGroupingToggle
                variant="home"
                value={dashboardGrouping.grouping}
                onChange={dashboardGrouping.setGrouping}
                disabled={dashboardGrouping.disabled || dashboardGrouping.status === "loading"}
                disabledTitle={dashboardGrouping.offline ? "Offline" : undefined}
              />
            ) : null}
            <label className="dashboard-header__show-finished">
              <input
                type="checkbox"
                checked={showFinished}
                onChange={(e) => setShowFinished(e.target.checked)}
              />
              Show finished
            </label>
            {!isMobile ? (
              <button
                type="button"
                className="icon-btn dashboard-header__view-toggle"
                aria-label={toggleViewLabel}
                title={toggleViewLabel}
                onClick={() => setDashboardView((v) => (v === "list" ? "kanban" : "list"))}
              >
                {dashboardView === "list" ? <Columns3 size={18} /> : <LayoutList size={18} />}
              </button>
            ) : null}
            {worktreesView ? <CollapseAllButtons scopeIds={scopeIds} flip={isMobile} /> : null}
          </div>
        </div>

        <DashboardPrefsToast />

        {dashboardGrouping.status === "loading" ? (
          <DashboardSkeleton view={dashboardView} showFinished={showFinished} isMobile={isMobile} />
        ) : worktreesView ? (
          <WorktreeDashboardBody
            api={api}
            projectFilter={projectFilter}
            view={dashboardView}
            showFinished={showFinished}
            isMobile={isMobile}
          />
        ) : (
          <AgentsDashboardBody
            api={api}
            projectFilter={projectFilter}
            view={dashboardView}
            showFinished={showFinished}
          />
        )}

        {/* Projects — below whichever body (hidden projects excluded). */}
        <DashboardProjectsSection projectFilter={projectFilter} />
      </div>
    </div>
  );
}
