import { useNavigate } from "react-router-dom";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";

/** The "projects" section below the dashboard bodies (hidden projects excluded). */
export function DashboardProjectsSection({ projectFilter }: { projectFilter?: string }) {
  const navigate = useNavigate();
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);

  const visibleProjects = projects
    .filter((p) => !p.hidden)
    .filter((p) => (projectFilter != null ? p.id === projectFilter : true));
  if (visibleProjects.length === 0) return null;

  return (
    <section className="dashboard-section">
      <div className="dashboard-section__label">projects</div>
      <div className="dashboard-card-list">
        {visibleProjects.map((p) => {
          const wts = worktrees.filter((w) => w.projectId === p.id);
          const activeCount = wts.filter((w) =>
            sessions.some(
              (s) =>
                s.worktreeId === w.id &&
                s.type === "agent" &&
                s.archivedAt == null &&
                ["working", "idle"].includes(sessionStates[s.id] ?? s.state),
            ),
          ).length;
          const href = `/project/${p.id}`;
          return (
            <a
              key={p.id}
              href={href}
              className="dashboard-card dashboard-card--project"
              onClick={(e) => {
                // Same modifier-key guard as SessionChip — let ctrl/cmd/shift/
                // middle-click open in a new tab instead of always intercepting.
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                navigate(href);
              }}
            >
              <span className="dashboard-card__primary">{p.name}</span>
              <span className="dashboard-card__secondary">
                {wts.length} {wts.length === 1 ? "worktree" : "worktrees"}
                {activeCount > 0 ? ` · ${activeCount} active` : ""}
              </span>
            </a>
          );
        })}
      </div>
    </section>
  );
}
