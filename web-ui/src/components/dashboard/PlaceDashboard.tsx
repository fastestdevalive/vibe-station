import { FolderOpen, Plus } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Project, Session, Worktree } from "@/api/types";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { BaseRef } from "@/lib/baseLayout";
import { openNewAgentDraft } from "@/lib/projectDraft";
import { sessionActivityAt, sortByActivity } from "@/lib/sessionActivity";
import { worktreeLabel } from "@/lib/sessionLabel";
import { sessionNeedsYou } from "@/lib/worktreeStatus";
import { AgentList, parentNote } from "./DashboardRows";
import { agentsInCheckout, useDashboardAgents, useFolderRows } from "./useBaseDashboardData";

/** Dashboard of a folder (`base.dir` non-empty) in a project or worktree. */
export function PlaceDashboard({
  api,
  base,
  project,
  worktree,
}: {
  api: ApiInstance;
  base: BaseRef & { kind: "project" | "worktree" };
  project: Project;
  worktree?: Worktree;
}) {
  const isMobile = useIsMobile();
  const all = useDashboardAgents();
  const inCheckout = agentsInCheckout(all, base.kind, base.id);
  const agents = inCheckout.filter((s: Session) => (s.dir ?? "") === base.dir);
  const folders = useFolderRows(base.kind, base.id, inCheckout);

  const needs = agents.filter((s) => sessionNeedsYou(s)).length;
  const newest = sortByActivity(agents, sessionActivityAt)[0];
  const submodule = folders.some((f) => f.dir === base.dir && f.submodule);
  const branch = worktree?.branch ?? project.defaultBranch;
  const where = worktree ? `${worktreeLabel(worktree)} worktree` : `${project.name} · project root`;

  return (
    <div className="bdash">
      <header className="bdash__head">
        <FolderOpen size={30} aria-hidden="true" />
        <div className="bdash__title">
          <h1 className="bdash__name bdash__name--mono">{`/${base.dir}`}</h1>
          <div className="bdash__meta">
            {where}
            {branch ? (
              <>
                {" · "}
                <span className="bdash__mono">{branch}</span>
              </>
            ) : null}
            {` · ${agents.length} agent${agents.length === 1 ? "" : "s"}`}
            {needs ? ` · ${needs} need${needs === 1 ? "s" : ""} you` : ""}
            {submodule ? " · git submodule" : ""}
            {newest ? (
              <>
                {" · active "}
                <RelativeTime at={sessionActivityAt(newest)} />
              </>
            ) : null}
          </div>
        </div>
        <button type="button" className="btn btn--primary" onClick={() => void openNewAgentDraft(api, { base })}>
          <Plus size={14} />
          New agent here
        </button>
      </header>
      <h2 className="bdash__section">Agents</h2>
      <section className="bdash__card" aria-label="Agents">
        <AgentList api={api} agents={agents} whereOf={parentNote(all)} />
        {agents.length === 0 ? <p className="bdash__empty">No agents</p> : null}
      </section>
      {/* Desktop only: the phone has no per-folder workspace, its tab strip lists every agent. */}
      {isMobile ? null : (
        <p className="bdash__note">
          This folder has its own workspace: the tab strip lists its agents only, and the files, splits and terminal you
          open here stay here. The root and other folders keep theirs.
        </p>
      )}
    </div>
  );
}
