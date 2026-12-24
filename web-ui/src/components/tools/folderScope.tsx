import { useIsMobile } from "@/hooks/useIsMobile";
import { useToolsBaseStore } from "@/lib/toolsPaneView";

export interface FolderScope {
  /** The folder base's directory, relative to its checkout. */
  dir: string;
  /** False when switched to the whole checkout. */
  scoped: boolean;
  kind: "project" | "worktree";
  setWhole: (whole: boolean) => void;
}

/** The folder the tools pane of `contextId` is scoped to; null outside a folder base (and on phones). */
export function useFolderScope(contextId: string | null): FolderScope | null {
  const isMobile = useIsMobile();
  const base = useToolsBaseStore((s) => s.base);
  const key = base ? `${base.id}:${base.dir}` : "";
  const whole = useToolsBaseStore((s) => !!s.wholeByKey[key]);
  const setWhole = useToolsBaseStore((s) => s.setWhole);
  if (isMobile || !base || !base.dir || base.id !== contextId) return null;
  if (base.kind !== "project" && base.kind !== "worktree") return null;
  return { dir: base.dir, scoped: !whole, kind: base.kind, setWhole: (w) => setWhole(key, w) };
}

/** Keeps the entries under the scoped folder; `outside` counts the rest. */
export function splitByDir<T extends { path: string }>(entries: T[], dir: string): { inside: T[]; outside: number } {
  if (!dir) return { inside: entries, outside: 0 };
  const inside = entries.filter((e) => e.path.startsWith(`${dir}/`));
  return { inside, outside: entries.length - inside.length };
}

/** `/dir` vs the whole checkout. */
export function FolderScopeBar({ scope, folderLabel, wholeLabel }: { scope: FolderScope; folderLabel?: string; wholeLabel?: string }) {
  const options = [
    { whole: false, label: folderLabel ?? `/${scope.dir}` },
    { whole: true, label: wholeLabel ?? (scope.kind === "worktree" ? "Worktree" : "Project") },
  ];
  return (
    <div className="tools-scope" role="group" aria-label="Scope">
      {options.map((o) => (
        <button
          key={String(o.whole)}
          type="button"
          className="tools-scope__btn"
          aria-pressed={scope.scoped !== o.whole}
          title={o.label}
          onClick={() => scope.setWhole(o.whole)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
