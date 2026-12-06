import { useCallback, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Columns3, GitBranch, GitCommitHorizontal, LayoutList, Sparkles } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Project, Session, Worktree } from "@/api/types";
import { AgentsDashboardBody } from "@/components/dashboard/AgentsDashboardBody";
import { CollapseAllButtons } from "@/components/dashboard/CollapseAllButtons";
import { DashboardGroupingToggle } from "@/components/dashboard/DashboardGroupingToggle";
import { DashboardPrefsToast } from "@/components/dashboard/DashboardPrefsToast";
import { DashboardSkeleton } from "@/components/dashboard/DashboardSkeleton";
import { DirectAgentsSection } from "@/components/dashboard/DirectAgentsSection";
import { useDashboardViewState } from "@/components/dashboard/useDashboardViewState";
import { useNarrowContainer } from "@/components/dashboard/useNarrowContainer";
import { WorktreeDashboardBody } from "@/components/dashboard/WorktreeDashboardBody";
import { useDashboardGrouping } from "@/hooks/useDashboardGrouping";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { createProjectDirectDraft, createProjectWorktreeDraft } from "@/lib/projectDraft";
import { buildWorktreeCards, directAgentsOf } from "@/lib/worktreeCards";

export interface ProjectHomeTabProps {
  api: ApiInstance;
  project: Project;
  sessions: Session[];
  worktrees: Worktree[];
  /**
   * Called when an Agents-mode worktree agent row is clicked. Reuses
   * Workspace.tsx's `handleAgentCreated`, which selects the target worktree
   * (and session) in the store before navigating — sidestepping the one-shot
   * worktree URL-sync gap rather than hand-rolling `navigate('/worktree/:wt/:sid')`.
   */
  onOpenAgent: (result: { worktreeId?: string; sessionId?: string }) => void;
}

/** Empty-state copy when the Direct agents section already lists agents. */
const OVERVIEW_EMPTY_TEXT = "No worktree agents yet.";
/** Below this content width the Overview forces the list: four kanban columns no longer fit. */
const OVERVIEW_KANBAN_MIN_PX = 640;

/**
 * The pinned "Overview" tab of the project workspace. Shows the project's
 * header, Direct agents section, Worktrees|Agents toggle row with git status
 * and Collapse all controls, and either WorktreeDashboardBody or
 * AgentsDashboardBody (worktreeOnly).
 */
export function ProjectHomeTab({
  api,
  project,
  sessions,
  worktrees,
  onOpenAgent,
}: ProjectHomeTabProps) {
  const [gitInitError, setGitInitError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [creating, setCreating] = useState<"worktree" | "direct" | null>(null);
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const directHeaderRef = useRef<HTMLButtonElement | null>(null);
  const homeRef = useRef<HTMLDivElement | null>(null);

  const dashboardGrouping = useDashboardGrouping();
  const { dashboardView: selectedView, setDashboardView, showFinished, setShowFinished } = useDashboardViewState();
  // Like Home on a phone, a narrow Overview is always the list whatever was picked (the pick is kept, not
  // overwritten). The Overview is a pane, so its own width counts as well as the viewport's.
  const paneNarrow = useNarrowContainer(homeRef, OVERVIEW_KANBAN_MIN_PX);
  const listForced = isMobile || paneNarrow;
  const dashboardView: "list" | "kanban" = listForced ? "list" : selectedView;

  const storeProjects = useServerStore((s) => s.projects);
  const storeWorktrees = useServerStore((s) => s.worktrees);
  const storeSessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);

  // `isGit`/`defaultBranch` come straight off the `project` prop: Workspace.tsx
  // re-derives `project` from the projects store each render, so git-init's
  // `applyProjectUpdated` flows back through the prop on the next render.
  const isGit = project.isGit;
  const defaultBranch = project.defaultBranch;

  const directAgents = useMemo(
    () => directAgentsOf(sessions, sessionStates, project.id),
    [sessions, sessionStates, project.id],
  );
  const isEmpty = worktrees.length === 0 && directAgents.length === 0;

  const directWaitingCount = useMemo(
    () => directAgents.filter((s) => (sessionStates[s.id] ?? s.state) === "waiting_for_human").length,
    [directAgents, sessionStates],
  );

  const openAgentRow = useCallback(
    (s: Session) => onOpenAgent({ worktreeId: s.worktreeId ?? undefined, sessionId: s.id }),
    [onOpenAgent],
  );

  const jumpToDirectAgents = useCallback(() => {
    directHeaderRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    directHeaderRef.current?.focus({ preventScroll: true });
  }, []);

  const scopeIds = useMemo(
    () =>
      buildWorktreeCards({
        projects: storeProjects,
        worktrees: storeWorktrees,
        sessions: storeSessions,
        sessionStates,
        projectFilter: project.id,
        includeProjectCards: false,
      })
        .map((c) => c.worktree?.id)
        .filter((id): id is string => Boolean(id)),
    [storeProjects, storeWorktrees, storeSessions, sessionStates, project.id],
  );

  // Mirrors DraftComposer.tsx's gitInitAndApply — apply THIS client's own HTTP
  // response to the store immediately rather than waiting on our own
  // `project:updated` WS echo. The store update re-derives `project` in the
  // parent, so the header flips on the next render without local state.
  const gitInitAndApply = useCallback(async () => {
    const res = await api.gitInitProject(project.id);
    const cur = useServerStore.getState().projects.find((p) => p.id === project.id);
    if (cur) {
      useServerStore.getState().applyProjectUpdated({
        ...cur,
        isGit: res.isGit,
        ...(res.defaultBranch ? { defaultBranch: res.defaultBranch } : {}),
      });
    }
    return res;
  }, [api, project.id]);

  const handleGitInit = async () => {
    setGitInitError(null);
    try {
      await gitInitAndApply();
    } catch {
      setGitInitError("Could not initialize git. Check the project path and try again.");
    }
  };

  // Opens a DRAFT that creates its worktree only on Start — the same path as
  // the sidebar's project "+" → "Agent in worktree" (`createProjectWorktreeDraft`),
  // so an abandoned draft never leaves an orphan worktree behind.
  // `DraftComposer` resolves its own default mode, so no `resolveDefaultModeId`
  // gate here (same reasoning as `handleNewDirectAgent` below).
  const handleNewWorktreeAgent = async () => {
    setActionError(null);
    if (!isGit) return;
    try {
      setCreating("worktree");
      const s = await createProjectWorktreeDraft(api, project.id);
      navigate(`/draft/${s.id}`);
    } catch {
      setActionError("Could not start a new draft. Please try again.");
    } finally {
      setCreating(null);
    }
  };

  // Opens a DRAFT direct-agent tab — same path as the tab-strip "+" button
  // (`createProjectDirectDraft`) — instead of creating a live agent
  // immediately, for consistency between the two "new direct agent" entry
  // points. `DraftComposer` (rendered by `Workspace.tsx`'s drafting branch once
  // the tab is active) resolves its own default mode.
  const handleNewDirectAgent = async () => {
    setActionError(null);
    try {
      setCreating("direct");
      const s = await createProjectDirectDraft(api, project.id);
      useWorkspaceStore.getState().setActiveSession(s.id);
    } catch {
      setActionError("Could not create the agent. Please try again.");
    } finally {
      setCreating(null);
    }
  };

  const newWorktreeDisabled = !isGit || creating !== null;
  const newDirectDisabled = creating !== null;
  const worktreesView =
    dashboardGrouping.grouping === "worktrees" && dashboardGrouping.status === "ready";
  const toggleViewLabel =
    dashboardView === "list" ? "Switch to kanban layout" : "Switch to list layout";

  return (
    <div className="project-home-scroll">
      <div className="project-home" ref={homeRef}>
        <header className="project-home__header">
          <div className="project-home__title">
            <h1 className="project-home__name">{project.name}</h1>
            <span className="project-home__path">{project.path}</span>
          </div>

          <div className="project-home__actions">
            <button
              type="button"
              className="project-home__action"
              onClick={handleNewWorktreeAgent}
              disabled={newWorktreeDisabled}
              title={!isGit ? "Run git init first" : undefined}
            >
              <GitBranch size={14} />
              New agent in worktree
            </button>
            <button
              type="button"
              className="project-home__action"
              onClick={handleNewDirectAgent}
              disabled={newDirectDisabled}
            >
              <Sparkles size={14} />
              New direct agent
            </button>
          </div>
        </header>

        <DirectAgentsSection
          api={api}
          projectId={project.id}
          sessions={sessions}
          headerRef={directHeaderRef}
        />

        <div className="project-home__toggle-row">
          {dashboardGrouping.status !== "unsupported" ? (
            <DashboardGroupingToggle
              variant="project"
              value={dashboardGrouping.grouping}
              onChange={dashboardGrouping.setGrouping}
              disabled={dashboardGrouping.disabled || dashboardGrouping.status === "loading"}
              disabledTitle={dashboardGrouping.offline ? "Offline" : undefined}
            />
          ) : null}

          <div className="project-home__git-status">
            {isGit ? (
              <span className="project-home__git-ok">
                <GitCommitHorizontal size={14} />
                ✓ {defaultBranch}
              </span>
            ) : (
              <>
                <span className="project-home__git-warn">⚠ Not a git repo</span>
                <button
                  type="button"
                  className="project-home__git-init"
                  onClick={handleGitInit}
                  disabled={creating !== null}
                >
                  Run git init
                </button>
              </>
            )}
            {gitInitError && <span className="project-home__error">{gitInitError}</span>}
          </div>

          <span className="project-home__spacer" />

          <label className="project-home__show-finished">
            <input
              type="checkbox"
              checked={showFinished}
              onChange={(e) => setShowFinished(e.target.checked)}
            />
            Show finished
          </label>
          {!listForced ? (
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
          {worktreesView ? <CollapseAllButtons scopeIds={scopeIds} /> : null}
        </div>

        <DashboardPrefsToast />

        {actionError && <div className="project-home__error">{actionError}</div>}

        {isEmpty ? (
          <div className="project-home__empty">
            <p className="project-home__empty-text">
              This project has no worktrees or direct agents yet. Create a worktree to start on a branch, or spin up a
              direct agent in this directory.
            </p>
          </div>
        ) : dashboardGrouping.status === "loading" ? (
          <DashboardSkeleton view={dashboardView} showFinished={showFinished} isMobile={isMobile} />
        ) : worktreesView ? (
          <WorktreeDashboardBody
            api={api}
            projectFilter={project.id}
            view={dashboardView}
            showFinished={showFinished}
            isMobile={isMobile}
            includeProjectCards={false}
            showProject={false}
            emptyText={directAgents.length > 0 ? OVERVIEW_EMPTY_TEXT : undefined}
            extraElsewhere={
              directWaitingCount > 0 ? { count: 1, onJump: jumpToDirectAgents } : undefined
            }
          />
        ) : (
          <AgentsDashboardBody
            api={api}
            projectFilter={project.id}
            worktreeOnly
            view={dashboardView}
            showFinished={showFinished}
            onOpenAgent={openAgentRow}
            emptyText={directAgents.length > 0 ? OVERVIEW_EMPTY_TEXT : undefined}
            extraElsewhere={
              directWaitingCount > 0
                ? { count: directWaitingCount, onJump: jumpToDirectAgents }
                : undefined
            }
          />
        )}
      </div>
    </div>
  );
}
