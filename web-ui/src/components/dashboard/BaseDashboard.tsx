import type { ApiInstance } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import type { BaseRef } from "@/lib/baseLayout";
import { PlaceDashboard } from "./PlaceDashboard";
import { ProjectDashboard } from "./ProjectDashboard";
import "./worktreeCard.css";
import "./baseDashboard.css";

/** The Dashboard of a project, and the phone's page for a project folder. Worktree roots have none; spaces and vibes have their own. */
export function BaseDashboard({ api, base }: { api: ApiInstance; base: BaseRef }) {
  const worktree = useServerStore((s) =>
    base.kind === "worktree" ? s.worktrees.find((w) => w.id === base.id) : undefined,
  );
  const projectId = base.kind === "project" ? base.id : worktree?.projectId;
  const project = useServerStore((s) => s.projects.find((p) => p.id === projectId));
  if (!project || (base.kind !== "project" && base.kind !== "worktree")) return null;
  if (base.kind === "worktree" && !base.dir) return null;
  if (base.kind === "project" && !base.dir) return <ProjectDashboard key={project.id} api={api} project={project} />;
  return (
    <PlaceDashboard
      key={`${base.kind}:${base.id}:${base.dir}`}
      api={api}
      base={{ kind: base.kind, id: base.id, dir: base.dir }}
      project={project}
      worktree={worktree}
    />
  );
}
