import { useEffect, useMemo, useState } from "react";
import type { ApiInstance } from "@/api";
import type { SearchResult } from "@/api/types";
import { ModeHeaderActionsHost } from "@/components/layout/TopActionsSlot";
import { checkoutOf } from "@/hooks/contentBridge";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { spaceSessionIds } from "@/lib/spaceMembership";
import { useSpacesStore } from "@/store/spacesStore";

interface Hit {
  checkoutId: string;
  result: SearchResult;
}

/** Content search across every checkout a space's agents work in, grouped by checkout. */
export function SpaceSearch({ api, spaceId }: { api: ApiInstance; spaceId: string }) {
  const space = useSpacesStore((s) => s.spaces.find((x) => x.id === spaceId));
  const sessions = useServerStore((s) => s.sessions);
  const worktrees = useServerStore((s) => s.worktrees);
  const projects = useServerStore((s) => s.projects);
  // A string, so session status events do not restart the search.
  const checkoutIds = useMemo(() => {
    if (!space) return "";
    const members = new Set(spaceSessionIds(space, sessions));
    const ids = sessions.filter((s) => members.has(s.id)).map((s) => s.worktreeId ?? s.projectId);
    return [...new Set(ids.filter((id): id is string => !!id))].join("\n");
  }, [space, sessions]);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [failed, setFailed] = useState(0);

  useEffect(() => {
    const q = query.trim();
    setHits(null);
    setFailed(0);
    if (!q || !checkoutIds) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const ids = checkoutIds.split("\n");
      void Promise.allSettled(
        ids.map(async (id) => ({
          checkoutId: id,
          result: await api.search(id, { q }, controller.signal, checkoutOf(id).kind === "worktree" ? "worktree" : "project"),
        })),
      ).then((all) => {
        if (controller.signal.aborted) return;
        setHits(all.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])));
        setFailed(all.filter((r) => r.status === "rejected").length);
      });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, query, checkoutIds]);

  const label = (id: string) => {
    const wt = worktrees.find((w) => w.id === id);
    const project = projects.find((p) => p.id === (wt?.projectId ?? id));
    return wt ? `${project?.name ?? ""} / ${wt.name ?? wt.branch}` : (project?.name ?? id);
  };
  const open = (id: string, path: string, line: number) => {
    const scope = checkoutOf(id).kind === "worktree" ? "worktree" : "project";
    useWorkspaceStore.getState().setActiveFilePathAtLine(id, path, line, undefined, { scope });
  };
  const count = checkoutIds ? checkoutIds.split("\n").length : 0;
  const shown = hits?.filter((h) => h.result.files.length > 0) ?? [];

  return (
    <div className="search-panel pane pane-stack">
      <div className="search-panel__bar actions-row">
        <span className="search-panel__title">Search</span>
        <ModeHeaderActionsHost mode="search" />
      </div>
      <div className="search-panel__controls">
        <div className="search-panel__input-wrap">
          <input
            type="text"
            className="search-panel__input"
            placeholder={`Search files in ${count} checkout${count === 1 ? "" : "s"}`}
            aria-label="Search query"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>
      <div className="search-panel__results">
        {failed > 0 ? <div className="search-panel__notice">Could not search {failed} of {count} checkouts.</div> : null}
        {hits && shown.length === 0 ? <div className="empty-state">No matches in any checkout of this space.</div> : null}
        {shown.map((h) => (
          <section key={h.checkoutId} className="tools-space-search__group" aria-label={label(h.checkoutId)}>
            <h3 className="tools-space-search__head">{label(h.checkoutId)}</h3>
            {h.result.files.map((f) => (
              <div key={f.path}>
                <div className="search-panel__file-header">
                  <span className="search-panel__file-path">{f.path}</span>
                  <span className="search-panel__match-count">{f.matches.length}</span>
                </div>
                {f.matches.map((m, i) => (
                  <button
                    key={`${m.line}:${i}`}
                    type="button"
                    className="search-panel__match-row"
                    onClick={() => open(h.checkoutId, f.path, m.line)}
                  >
                    <span className="search-panel__line-number">{m.line}</span>
                    <span className="search-panel__match-text">
                      <span>{m.pre}</span>
                      <mark>{m.mid}</mark>
                      <span>{m.post}</span>
                    </span>
                  </button>
                ))}
              </div>
            ))}
            {h.result.truncated ? <div className="search-panel__notice">Results truncated.</div> : null}
          </section>
        ))}
      </div>
    </div>
  );
}
