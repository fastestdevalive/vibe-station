import { useRef, useState } from "react";
import { Copy, PanelLeft, Plus } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Project, Worktree } from "@/api/types";
import { ProjectIcon } from "@/components/projects/ProjectIcon";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { openNewAgentDraft } from "@/lib/projectDraft";
import { openBase, openBaseInNewWindow } from "@/lib/baseRoutes";
import { bucketForRollup } from "@/lib/bucketForRollup";
import { worktreeLabel } from "@/lib/sessionLabel";
import { resolveSessionStatus } from "@/lib/statusBadge";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";
import { CollapseAllButtons } from "./CollapseAllButtons";
import { DashboardPrefsToast } from "./DashboardPrefsToast";
import { FolderList } from "./DashboardRows";
import { WorktreeDashboardBody } from "./WorktreeDashboardBody";
import { folderRows, useDashboardAgents, useFolderRows } from "./useBaseDashboardData";
import { useDashboardViewState } from "./useDashboardViewState";
import { OVERVIEW_KANBAN_MIN_PX, useNarrowContainer } from "./useNarrowContainer";

type ProjectGrouping = "status" | "type";

const GROUPING_OPTIONS: { value: ProjectGrouping; label: string }[] = [
  { value: "status", label: "By status" },
  { value: "type", label: "By type" },
];

/** A worktree no agent runs in: the dashboard cards leave these out. */
function EmptyWorktreeRow({ worktree }: { worktree: Worktree }) {
  const stat = useServerStore((s) => s.diffStats[worktree.id]);
  const changed = stat?.state === "ok" && stat.insertions + stat.deletions > 0;
  return (
    <button
      type="button"
      className="bdash__row"
      title="Open this worktree"
      onClick={() => openBase({ kind: "worktree", id: worktree.id, dir: "" })}
    >
      <WorktreeIcon size={14} />
      <span className="bdash__grow">{worktreeLabel(worktree)}</span>
      <span className="bdash__side bdash__mono">
        {worktree.branch}
        {changed ? ` · +${stat.insertions} −${stat.deletions}` : ""}
      </span>
    </button>
  );
}

/** Non-git projects cannot have worktrees: offer `git init` here. */
function GitInit({ api, project }: { api: ApiInstance; project: Project }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = async () => {
    setBusy(true);
    setFailed(false);
    try {
      // Apply this client's own response rather than waiting for the `project:updated` echo.
      const res = await api.gitInitProject(project.id);
      useServerStore.getState().applyProjectUpdated({
        ...project,
        isGit: res.isGit,
        ...(res.defaultBranch ? { defaultBranch: res.defaultBranch } : {}),
      });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="bdash__git">
      <span className="project-home__git-warn">⚠ Not a git repo</span>
      <button type="button" className="project-home__git-init" onClick={() => void run()} disabled={busy}>
        Run git init
      </button>
      {failed ? (
        <span className="project-home__error">Could not initialize git. Check the project path and try again.</span>
      ) : null}
    </div>
  );
}

export function ProjectDashboard({ api, project }: { api: ApiInstance; project: Project }) {
  const all = useDashboardAgents();
  const allSessions = useServerStore((s) => s.sessions);
  const allWorktrees = useServerStore((s) => s.worktrees);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const foldersByBase = useFoldersStore((s) => s.byBase);
  // "Home" is the sidebar showing every project.
  const onHome = useWorkspaceStore((s) => s.sidebarFocusProjectId == null);
  const setFocus = useWorkspaceStore((s) => s.setSidebarFocusProject);
  const { showFinished, setShowFinished } = useDashboardViewState();
  const [grouping, setGrouping] = useState<ProjectGrouping>("status");
  const dashRef = useRef<HTMLDivElement | null>(null);
  const narrow = useNarrowContainer(dashRef, OVERVIEW_KANBAN_MIN_PX);
  const base = { kind: "project" as const, id: project.id, dir: "" };

  const worktrees: Worktree[] = allWorktrees.filter((w) => w.projectId === project.id && !w.hiddenAt);
  const wtIds = new Set(worktrees.map((w) => w.id));
  const rootAgents = all.filter((s) => !s.worktreeId && s.projectId === project.id);
  const emptyWorktrees = worktrees.filter((w) => !all.some((s) => s.worktreeId === w.id));
  const agents = [...rootAgents, ...all.filter((s) => s.worktreeId && wtIds.has(s.worktreeId))];
  const rootFolders = useFolderRows("project", project.id, rootAgents);
  const worktreeFolderGroups = worktrees.flatMap((w) => {
    const wtAgents = all.filter((s) => s.worktreeId === w.id);
    const folders = folderRows(foldersByBase[folderListKey("worktree", w.id)] ?? [], wtAgents);
    return folders.length > 0 ? [{ worktree: w, folders }] : [];
  });
  const hasFolders = rootFolders.length > 0 || worktreeFolderGroups.length > 0;

  const needsCount = agents.filter((s) => {
    const { status, pr } = resolveSessionStatus(s, sessionStates, allSessions, allWorktrees);
    return bucketForRollup(status, pr) === "needs-you";
  }).length;
  const tauri = "__TAURI_INTERNALS__" in window;

  return (
    <div ref={dashRef} className={grouping === "status" && !narrow ? "bdash bdash--wide" : "bdash"}>
      <header className="bdash__head">
        <ProjectIcon project={project} size={30} />
        <div className="bdash__title">
          <h1 className="bdash__name">{project.name}</h1>
          <div className="bdash__meta">
            {project.defaultBranch ? `${project.defaultBranch} · ` : ""}
            {worktrees.length} worktree{worktrees.length === 1 ? "" : "s"} · {agents.length} agent
            {agents.length === 1 ? "" : "s"}
            {needsCount ? ` · ${needsCount} need${needsCount === 1 ? "s" : ""} you` : ""}
          </div>
        </div>
        {onHome ? (
          <>
            <button
              type="button"
              className="btn btn--secondary"
              title="Show only this project in the sidebar"
              onClick={() => setFocus(project.id)}
            >
              <PanelLeft size={14} />
              Focus in sidebar
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => openBaseInNewWindow(base)}>
              <Copy size={14} />
              {tauri ? "Open in new window" : "Open in new tab"}
            </button>
          </>
        ) : null}
        <button type="button" className="btn btn--primary" onClick={() => void openNewAgentDraft(api, { base })}>
          <Plus size={14} />
          New agent
        </button>
      </header>
      {!project.isGit ? <GitInit api={api} project={project} /> : null}
      <div className="bdash__toolbar">
        <SegmentedControl
          options={GROUPING_OPTIONS}
          value={grouping}
          onChange={(v) => setGrouping(v as ProjectGrouping)}
        />
        <div className="dashboard-header__actions">
          <label className="dashboard-header__show-finished">
            <input type="checkbox" checked={showFinished} onChange={(e) => setShowFinished(e.target.checked)} />
            Show finished
          </label>
          <CollapseAllButtons scopeIds={worktrees.filter((w) => !emptyWorktrees.includes(w)).map((w) => w.id)} />
        </div>
      </div>
      <DashboardPrefsToast />
      <WorktreeDashboardBody
        api={api}
        projectFilter={project.id}
        view={narrow ? "list" : "kanban"}
        groupBy={grouping}
        showFinished={showFinished}
        showDirectAgents
        showProject={false}
        isMobile={false}
        emptyText={agents.length > 0 ? "Every agent here is finished" : "No agents yet"}
      />
      {grouping === "type" ? (
        <>
          {emptyWorktrees.length > 0 ? (
            <section className="bdash__card bdash__after-cards" aria-label="Worktrees without agents">
              {emptyWorktrees.map((w) => (
                <EmptyWorktreeRow key={w.id} worktree={w} />
              ))}
            </section>
          ) : null}
          <section className="dashboard-section bdash__subdirs" aria-label="Folders">
            <div className="dashboard-section__label">Folders</div>
            {hasFolders ? (
              <div className="bdash__card">
                <FolderList base={base} folders={rootFolders} />
                {worktreeFolderGroups.map(({ worktree: w, folders }) => (
                  <div key={w.id}>
                    <div className="bdash__empty">{worktreeLabel(w)}</div>
                    <FolderList base={{ kind: "worktree", id: w.id, dir: "" }} folders={folders} />
                  </div>
                ))}
              </div>
            ) : (
              <p className="wbody__empty">No folders</p>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
