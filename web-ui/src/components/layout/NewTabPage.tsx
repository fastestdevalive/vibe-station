/** Body of a "+" tab: this checkout's changes and artifacts, and the two ways to open something else. */
import { useEffect, useState } from "react";
import { Bot, Package, Search, SquareTerminal } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { ChangedPathEntry } from "@/api/types";
import { useArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { artifactTab, diffTab, type BaseRef, type CheckoutRef, type TabDescriptor } from "@/lib/baseLayout";
import { runCommand } from "@/lib/commands";
import { shortcutHints } from "@/lib/shortcutHints";

interface NewTabPageProps {
  api: ApiInstance;
  base: BaseRef;
  /** Checkout the lists read; null for a place with none (a Vibe, an empty space). */
  checkout: CheckoutRef | null;
  onPick: (tab: TabDescriptor) => void;
  /** Absent where a new agent cannot be started from here. */
  onNewAgent?: () => void;
  /** Absent where a shell cannot be started from here. */
  onNewTerminal?: () => void;
}

export function NewTabPage({ api, base, checkout, onPick, onNewAgent, onNewTerminal }: NewTabPageProps) {
  const scope = checkout && checkout.kind !== "vibe" ? checkout : null;
  const [changes, setChanges] = useState<ChangedPathEntry[]>([]);
  const dir = base.dir || undefined;
  useEffect(() => {
    let alive = true;
    setChanges([]);
    if (!scope) return undefined;
    void api
      .listChangedPaths(scope.id, "local", undefined, scope.kind as "worktree" | "project", undefined, undefined, dir)
      .then((c) => alive && setChanges(c))
      .catch(() => {
        /* the list stays empty */
      });
    return () => {
      alive = false;
    };
    // `scope` is rebuilt on every render; its parts are the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, scope?.kind, scope?.id, dir]);

  useArtifactScope(api, scope?.kind === "project" ? "project" : "worktree", scope?.id);
  const artifacts = useArtifactsStore((s) => (scope ? s.byScope[scope.id]?.rows : undefined)) ?? [];

  return (
    <div className="new-tab-page">
      <section>
        <h4>Changes · {changes.length}</h4>
        {changes.length === 0 ? <div className="new-tab-page__none">No changes</div> : null}
        {scope
          ? changes.map((c) => (
              <button type="button" key={c.path} className="new-tab-page__row" onClick={() => onPick(diffTab(scope, c.path))}>
                <span className="new-tab-page__status">{c.status}</span>
                <span className="new-tab-page__name">{c.path}</span>
              </button>
            ))
          : null}
      </section>
      <section>
        <h4>Artifacts · {artifacts.length}</h4>
        {scope
          ? artifacts.map((a) => (
              <button type="button" key={a.id} className="new-tab-page__row" onClick={() => onPick(artifactTab(scope, a.id))}>
                <Package size={14} aria-hidden />
                <span className="new-tab-page__name">{a.displayPath}</span>
              </button>
            ))
          : null}
        <h4>Open</h4>
        <button type="button" className="new-tab-page__row" onClick={() => runCommand("quickOpen")}>
          <Search size={14} aria-hidden />
          <span className="new-tab-page__name">Go to file…</span>
          <span className="new-tab-page__kbd">{shortcutHints().quickOpen}</span>
        </button>
        {onNewAgent ? (
          <button type="button" className="new-tab-page__row" onClick={onNewAgent}>
            <Bot size={14} aria-hidden />
            <span className="new-tab-page__name">New agent…</span>
          </button>
        ) : null}
        {onNewTerminal ? (
          <button type="button" className="new-tab-page__row" onClick={onNewTerminal}>
            <SquareTerminal size={14} aria-hidden />
            <span className="new-tab-page__name">New terminal</span>
          </button>
        ) : null}
      </section>
    </div>
  );
}
