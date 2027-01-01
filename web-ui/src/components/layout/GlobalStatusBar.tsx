import { useEffect, useState, type ReactNode, useRef } from "react";
import { Folder, GitBranch } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Project, Session, Worktree } from "@/api/types";
import { useLayout } from "@/hooks/useLayout";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useVirtualKeyboardVisible } from "@/hooks/useVirtualKeyboardVisible";
import { useWorkspaceStore } from "@/hooks/useStore";
import { LspStatusRow } from "@/components/layout/LspStatusRow";
import { LimitsBar } from "@/components/limits/LimitsBar";
import { SpaceIcon } from "@/components/spaces/SpaceIcon";
import type { BaseRef } from "@/lib/baseLayout";
import { baseKey } from "@/lib/baseLayout";
import { worktreeLabel } from "@/lib/sessionLabel";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { registerCommand } from "@/lib/commands";
import { useMapViewStore } from "@/store/mapViewStore";
import { preloadMap } from "@/components/map/loadMapLayer";
import { enterMapForPlace, leaveMapForAgent } from "@/components/map/openFromMap";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { McpChip } from "@/components/mcp/McpChip";

interface GlobalStatusBarProps {
  /** Untyped like `LspStatusRow`'s own `api`: forwarded to the LSP hooks. */
  api: unknown;
  projects: Project[];
  worktrees: Worktree[];
  /** The place on screen (from the URL). Absent/null: fall back to the active project/worktree. */
  base?: BaseRef | null;
  /** In a space: the focused agent or terminal, whose real place follows the space name. */
  focused?: Session | null;
  /** The `/vibes` list. */
  vibeList?: boolean;
}

interface Crumb {
  key: string;
  body: ReactNode;
  /** Plain text for the whole crumb's tooltip. */
  text: string;
  title?: string;
  className?: string;
  onClick?: () => void;
}

const FOLDER_MAX = 40;

/** Long folder paths are cut in the middle; the full path stays in the tooltip. */
export function truncateMiddle(path: string, max = FOLDER_MAX): string {
  if (path.length <= max) return path;
  const head = Math.ceil((max - 1) / 2);
  return `${path.slice(0, head)}…${path.slice(path.length - (max - 1 - head))}`;
}

/** What `.git/HEAD` names when it is not the default branch: the branch, or a short sha when detached. */
export function offDefaultHead(head: string, defaultBranch?: string): string | null {
  const text = head.trim();
  const branch = text.match(/^ref: refs\/heads\/(.+)$/)?.[1];
  if (branch) {
    const isDefault = defaultBranch ? branch === defaultBranch : branch === "main" || branch === "master";
    return isDefault ? null : branch;
  }
  return /^[0-9a-f]{40,}$/i.test(text) ? text.slice(0, 7) : null;
}

/**
 * The project root's checked-out branch when it is worth saying. The daemon has no field for it, so it is read from
 * the root's `.git/HEAD`; re-read when the window gets focus. A root that is itself a linked worktree shows nothing.
 */
function useRootBranch(api: unknown, project: Project | undefined, enabled: boolean): string | null {
  const [head, setHead] = useState<{ id: string; branch: string | null } | null>(null);
  const id = enabled && project?.isGit ? project.id : null;
  const defaultBranch = project?.defaultBranch;
  useEffect(() => {
    const getFile = (api as Partial<ApiInstance>).getFile;
    if (!id || !getFile) return;
    let cancelled = false;
    const read = () => {
      getFile
        .call(api, id, ".git/HEAD", "project")
        .then((text) => {
          if (!cancelled) setHead({ id, branch: offDefaultHead(text, defaultBranch) });
        })
        .catch(() => {
          if (!cancelled) setHead({ id, branch: null });
        });
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", read);
    };
  }, [api, id, defaultBranch]);
  return id && head?.id === id ? head.branch : null;
}

/** Files, opened on a folder of a checkout. */
function showFolder(contextId: string, dir: string): void {
  const store = useWorkspaceStore.getState();
  store.revealToolsPane(contextId, "files");
  const tools = useToolsBaseStore.getState();
  // A folder base's tools pane is already scoped to it; elsewhere the tree has to expand to it.
  if (tools.base?.id === contextId && tools.base.dir === dir) tools.setWhole(`${contextId}:${dir}`, false);
  else store.requestTreeReveal(contextId, dir);
}

/**
 * The bottom status bar: where you are (project › worktree › folder; a space or Vibe first), the usage limits and the
 * language server of the active worktree/project. A branch shows only for a project root that is off its default
 * branch, since agents there commit to it. Hidden on phones while the keyboard is up.
 */
export function GlobalStatusBar({ api, projects, worktrees, base, focused, vibeList }: GlobalStatusBarProps) {
  const { activeProjectId, activeWorktreeId } = useLayout();
  const isMobile = useIsMobile();
  const keyboardVisible = useVirtualKeyboardVisible();
  const space = useSpacesStore((s) => (base?.kind === "space" ? s.spaces.find((x) => x.id === base.id) : undefined));
  // Also a Vibe's tab in a space: its folder has no language server.
  const inVibe = useWorkspaceStore((s) => s.activeVibeContextId != null);
  const vibe = useVibesStore((s) => (base?.kind === "vibe" ? s.vibes.find((x) => x.id === base.id) : undefined));
  const placeKey = base ? baseKey(base) : null;
  const placeView = useMapViewStore((s) => (placeKey ? (s.viewByPlace[placeKey] ?? "tabs") : "tabs"));

  // The real place to name: the base's, a space's focused session's, else the active one.
  let worktreeId: string | null = null;
  let projectId: string | null = null;
  let dir = "";
  if (base?.kind === "worktree") {
    worktreeId = base.id;
    dir = base.dir;
  } else if (base?.kind === "project") {
    projectId = base.id;
    dir = base.dir;
  } else if (base?.kind === "space") {
    worktreeId = focused?.worktreeId ?? null;
    projectId = focused?.projectId ?? null;
    dir = focused?.dir ?? "";
  } else if (!base && !vibeList) {
    worktreeId = activeWorktreeId;
    projectId = activeProjectId;
  }
  const wt = worktrees.find((w) => w.id === worktreeId);
  const project = projects.find((p) => p.id === (wt?.projectId ?? projectId));
  const rootBranch = useRootBranch(api, project, !wt && (base?.kind !== "space" || !!focused));

  // The keyboard's Tabs/Map switch, there while the buttons are (also with the bar hidden on a phone).
  const baseRef = useRef(base);
  baseRef.current = base;
  useEffect(() => {
    if (!placeKey) return undefined;
    return registerCommand("toggleMapView", {
      run: () => {
        const at = baseRef.current!;
        if (useMapViewStore.getState().viewByPlace[placeKey] === "map") void leaveMapForAgent(at);
        else enterMapForPlace(at);
      },
    });
  }, [placeKey]);

  if (isMobile && keyboardVisible) return null;

  const crumbs: Crumb[] = [];
  if (base?.kind === "vibe" || vibeList) {
    crumbs.push({ key: "vibes", body: "Vibes", text: "Vibes" });
    if (vibe) crumbs.push({ key: "vibe", body: vibe.name, text: vibe.name });
  } else {
    if (space) {
      crumbs.push({
        key: "space",
        text: space.name,
        title: `Space: ${space.name}`,
        body: (
          <>
            <SpaceIcon space={space} size={11} />
            {space.name}
          </>
        ),
      });
    }
    if (project) crumbs.push({ key: "project", body: project.name, text: project.name });
    if (wt) {
      const name = worktreeLabel(wt);
      crumbs.push({
        key: "worktree",
        text: name,
        title: `${name} worktree · ${wt.branch}`,
        body: (
          <>
            <GitBranch size={11} aria-hidden />
            {name}
          </>
        ),
      });
    } else if (project && rootBranch) {
      crumbs.push({
        key: "branch",
        body: rootBranch,
        text: rootBranch,
        className: "global-status-bar__crumb-seg--off",
        title: `The project root is checked out on ${rootBranch}, not its default branch. Agents in the root commit there.`,
      });
    }
    const contextId = wt?.id ?? project?.id;
    if (dir && contextId) {
      crumbs.push({
        key: "folder",
        text: `/${dir}`,
        title: `Open Files on /${dir}`,
        className: "global-status-bar__crumb-seg--folder",
        onClick: () => showFolder(contextId, dir),
        body: (
          <>
            <Folder size={11} aria-hidden />
            {truncateMiddle(`/${dir}`)}
          </>
        ),
      });
    }
  }

  // The LSP status follows what is being viewed: a worktree, else the project.
  const lspWorktreeId = activeWorktreeId ?? activeProjectId ?? null;
  const scope = activeWorktreeId ? "worktree" : "project";

  return (
    <footer className="global-status-bar">
      {crumbs.length ? (
        <span className="global-status-bar__crumb" title={crumbs.map((c) => c.text).join(" › ")}>
          {crumbs.map((c, i) => {
            const cls = [
              "global-status-bar__crumb-seg",
              i === crumbs.length - 1 ? "global-status-bar__crumb-seg--highlight" : "",
              c.className ?? "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <span key={c.key} style={{ display: "contents" }}>
                {i > 0 ? <span className="global-status-bar__crumb-sep">›</span> : null}
                {c.onClick ? (
                  <button type="button" className={cls} title={c.title} onClick={c.onClick}>
                    {c.body}
                  </button>
                ) : (
                  <span className={cls} title={c.title}>
                    {c.body}
                  </span>
                )}
              </span>
            );
          })}
        </span>
      ) : (
        <span className="global-status-bar__crumb">
          <span className="global-status-bar__crumb-seg">—</span>
        </span>
      )}
      <div className="global-status-bar__spacer" />
      {base ? (
        <div
          className="global-status-bar__view-switch"
          role="group"
          aria-label="View mode"
          data-testid="view-switch"
          onPointerEnter={() => void preloadMap()}
          onFocus={() => void preloadMap()}
        >
          <button
            type="button"
            className={`global-status-bar__view-btn${placeView === "tabs" ? " is-active" : ""}`}
            aria-pressed={placeView === "tabs"}
            onClick={() => void leaveMapForAgent(base)}
          >
            Tabs
          </button>
          <button
            type="button"
            className={`global-status-bar__view-btn${placeView === "map" ? " is-active" : ""}`}
            aria-pressed={placeView === "map"}
            onClick={() => enterMapForPlace(base)}
          >
            Map
          </button>
        </div>
      ) : null}
      <LimitsBar />
      <McpChip />
      {base?.kind !== "vibe" && !inVibe && (activeWorktreeId != null || activeProjectId != null) ? (
        <LspStatusRow api={api} worktreeId={lspWorktreeId} scope={scope} />
      ) : null}
    </footer>
  );
}
