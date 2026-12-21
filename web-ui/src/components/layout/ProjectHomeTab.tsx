import { useCallback, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Columns3, GitBranch, GitCommitHorizontal, LayoutList, Sparkles } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Project, Session, Worktree } from "@/api/types";
import { CollapseAllButtons } from "@/components/dashboard/CollapseAllButtons";
import { DashboardFilterMenu } from "@/components/dashboard/DashboardFilterMenu";
import { DashboardPrefsToast } from "@/components/dashboard/DashboardPrefsToast";
import { useDashboardViewState } from "@/components/dashboard/useDashboardViewState";
import { useDashboardLayout } from "@/hooks/useDashboardLayout";
import { useNarrowContainer } from "@/components/dashboard/useNarrowContainer";
import { WorktreeDashboardBody } from "@/components/dashboard/WorktreeDashboardBody";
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
}

/** Below this content width the Overview forces the list: four kanban columns no longer fit. */
const OVERVIEW_KANBAN_MIN_PX = 640;

/**
 * The pinned "Overview" tab of the project workspace. Shows the project's
 * header (with the "New agent" buttons and the filter), git status and view
 * controls, and the same mixed worktree + direct-agent cards as Home.
 */
export function ProjectHomeTab({
  api,
  project,
  sessions,
  worktrees,
}: ProjectHomeTabProps) {
  const [gitInitError, setGitInitError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [creating, setCreating] = useState<"worktree" | "direct" | null>(null);
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const homeRef = useRef<HTMLDivElement | null>(null);

  const {
    dashboardView: selectedView,
    setDashboardView,
    showFinished,
    setShowFinished,
  } = useDashboardViewState();
  // This project dashboard's own "Show direct agents" filter (`hiddenDirectAgentProjects`,
  // daemon-stored per project). It never reads or writes Home's flag.
  const layout = useDashboardLayout();
  const showDirectAgents = !layout.hiddenDirectProjects.has(project.id);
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

  const scopeIds = useMemo(
    () =>
      buildWorktreeCards({
        projects: storeProjects,
        worktrees: storeWorktrees,
        sessions: storeSessions,
        sessionStates,
        projectFilter: project.id,
        includeDirectAgents: false,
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
            {layout.status !== "unsupported" ? (
              <DashboardFilterMenu
                showDirectAgents={showDirectAgents}
                onShowDirectAgentsChange={() => layout.toggleShowDirectAgents(project.id)}
                disabled={layout.disabled}
                disabledTitle={layout.offline ? "Offline" : undefined}
              />
            ) : null}
          </div>
        </header>

        <div className="project-home__toggle-row">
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
          <CollapseAllButtons scopeIds={scopeIds} />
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
        ) : (
          <WorktreeDashboardBody
            api={api}
            projectFilter={project.id}
            view={dashboardView}
            showFinished={showFinished}
            showDirectAgents={showDirectAgents}
            isMobile={isMobile}
            showProject={false}
            emptyText="No active agent sessions in this project."
          />
        )}
      </div>
    </div>
  );
}
