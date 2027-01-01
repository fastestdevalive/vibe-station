/** Navigation contract. */
import type { Session } from "@/api/types";
import type { BaseRef } from "@/lib/baseLayout";
import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionDir } from "@/lib/sessionDir";
import { openingAgentOf } from "@/lib/sessionVisibility";

/** The base a session lives in; null for a session with no vibe, worktree or project (global draft). */
export function baseOfSession(
  s: Pick<Session, "vibeId" | "worktreeId" | "projectId" | "dir" | "state" | "draftConfig">,
): BaseRef | null {
  if (s.vibeId) return { kind: "vibe", id: s.vibeId, dir: "" };
  if (s.worktreeId) return { kind: "worktree", id: s.worktreeId, dir: sessionDir(s) };
  if (s.projectId) return { kind: "project", id: s.projectId, dir: sessionDir(s) };
  return null;
}

const PREFIX: Record<BaseRef["kind"], string> = {
  project: "/project",
  worktree: "/worktree",
  space: "/spaces",
  vibe: "/vibes",
};

/** Route of a base, optionally with a session selected (`?dir=` only for project/worktree folders). */
export function pathForBase(ref: BaseRef, sessionId?: string): string {
  const path = `${PREFIX[ref.kind]}/${encodeURIComponent(ref.id)}${sessionId ? `/${encodeURIComponent(sessionId)}` : ""}`;
  const folder = ref.kind === "project" || ref.kind === "worktree" ? ref.dir : "";
  return folder ? `${path}?dir=${encodeURIComponent(folder)}` : path;
}

/** The `?dir=` query string for a session's folder, or `""` when it is at the root (or absent). */
export function sessionDirSearch(s: Pick<Session, "dir" | "state" | "draftConfig"> | undefined): string {
  const dir = s ? sessionDir(s) : "";
  return dir ? `?dir=${encodeURIComponent(dir)}` : "";
}

/** Inverse of `pathForBase`; null for any other route (including the `/vibes` list). */
export function parseBasePath(pathname: string, search = ""): BaseRef | null {
  const [, head, rawId] = pathname.split("/");
  const kind = (Object.keys(PREFIX) as BaseRef["kind"][]).find((k) => PREFIX[k] === `/${head}`);
  if (!kind || !rawId) return null;
  const dir = kind === "project" || kind === "worktree" ? (new URLSearchParams(search).get("dir") ?? "") : "";
  return { kind, id: decodeURIComponent(rawId), dir };
}

let navigator_: ((to: string) => void) | null = null;

/** The router's `navigate`, registered once by `<AppDialogs>` so non-React code can open things. */
export function registerNavigator(navigate: (to: string) => void): () => void {
  navigator_ = navigate;
  return () => {
    if (navigator_ === navigate) navigator_ = null;
  };
}

/** Navigate using the registered app router navigator. */
export function navigateTo(to: string): void {
  navigator_?.(to);
}

/** Show a session in its base, or inside a space when `inSpace` (a space id) is given. */
export function openSession(sessionId: string, opts?: { inSpace?: string }): void {
  const s = useServerStore.getState().sessions.find((x) => x.id === sessionId);
  if (!s) return;
  const base: BaseRef | null = opts?.inSpace ? { kind: "space", id: opts.inSpace, dir: "" } : baseOfSession(s);
  if (s.state === "drafting" && s.draftConfig?.entryPoint !== "tab") navigator_?.(`/draft/${s.id}`);
  else if (!base) navigator_?.(`/session/${s.id}`);
  // Desktop names a terminal in the path so its tab is activated (the path then drops it); phones keep their dock.
  else {
    const phone = !!window.matchMedia?.(MOBILE_QUERY).matches;
    navigator_?.(pathForBase(base, s.type === "terminal" && phone ? undefined : s.id));
  }
}

/** Route of a base picked from a list: on desktop a worktree opens on an agent (`openingAgentOf`). */
export function pathToOpenBase(ref: BaseRef): string {
  if (ref.kind !== "worktree" || ref.dir || window.matchMedia?.(MOBILE_QUERY).matches) return pathForBase(ref);
  const { sessions } = useServerStore.getState();
  const lastId = useWorkspaceStore.getState().lastSessionByWorktree[ref.id];
  return pathForBase(ref, openingAgentOf(sessions.filter((s) => s.worktreeId === ref.id), lastId)?.id);
}

/** Show a base in this window. */
export function openBase(ref: BaseRef): void {
  navigator_?.(pathToOpenBase(ref));
}

/** The full-screen draft composer for a new subagent under `parentSessionId`. */
export const subagentDraftPath = (parentSessionId: string): string => `/draft/subagent/${encodeURIComponent(parentSessionId)}`;

export function openNewSubagent(parentSessionId: string): void {
  navigator_?.(subagentDraftPath(parentSessionId));
}

type Invoke = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;

/** Open a base in a new OS window (Tauri) or a new browser tab (web). */
export function openBaseInNewWindow(ref: BaseRef): void {
  const tauri = (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__;
  if (!tauri) {
    window.open(pathForBase(ref), "_blank", "noopener");
    return;
  }
  const fallback = () => openBase(ref);
  if (ref.kind === "space") {
    tauri.invoke("open_space_window", { spaceId: ref.id }).catch(fallback);
    return;
  }
  const projectId =
    ref.kind === "project"
      ? ref.id
      : ref.kind === "worktree"
        ? useServerStore.getState().worktrees.find((w) => w.id === ref.id)?.projectId
        : undefined;
  if (!projectId) {
    fallback(); // vibes have no window command
    return;
  }
  tauri
    .invoke("open_project_window", {
      projectId,
      worktreeId: ref.kind === "worktree" ? ref.id : null,
      dir: ref.dir || null,
    })
    .catch(fallback);
}
