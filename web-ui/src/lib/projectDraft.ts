import { create } from "zustand";
import { openAgent } from "@/components/map/mapNavigation";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import type { BaseRef } from "@/lib/baseLayout";
import { apiErrorText } from "@/lib/apiErrorText";
import { openBase, pathForBase } from "@/lib/baseRoutes";
import { showToast } from "@/lib/toast";
import { useServerStore } from "@/hooks/useServerStore";

// Two lifetimes for "New agent in folder…": the Folder row stays for as long as the browser tab (so a reload
// before a folder is chosen keeps it), while the picker opens itself only once.
const FOLDER_PICKS_KEY = "vst-folder-pick-drafts";
const pendingFolderTyping = new Set<string>();

function readFolderPicks(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(FOLDER_PICKS_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}

/** Every draft opened with "New agent in folder…". Reactive, because the daemon's push can mount the
 *  composer before the create call returns and the draft gets marked. */
export const useFolderPickDrafts = create<{ ids: ReadonlySet<string> }>(() => ({ ids: new Set(readFolderPicks()) }));

/** Mark a draft so it shows the Folder row, with "Another folder…" typing open on the next mount. */
export function markDraftAnotherFolder(sessionId: string): void {
  pendingFolderTyping.add(sessionId);
  useFolderPickDrafts.setState((s) => ({ ids: new Set(s.ids).add(sessionId) }));
  try {
    sessionStorage.setItem(FOLDER_PICKS_KEY, JSON.stringify([...useFolderPickDrafts.getState().ids]));
  } catch {
    // Storage can be unavailable; the row then only lasts until a reload.
  }
}

/** Consume the one-shot "Another folder…" flag for a draft. */
export function consumeDraftAnotherFolder(sessionId: string | null): boolean {
  if (!sessionId) return false;
  return pendingFolderTyping.delete(sessionId);
}

export interface NewAgentDraftRequest {
  base: BaseRef;
  anotherFolder?: boolean;
  spaceId?: string;
  useWorktree?: boolean;
  /** Project bases only: preselect this existing worktree. */
  existingWorktreeId?: string;
}

/**
 * A draft agent TAB in a project folder (`entryPoint: "tab"`: no project or worktree fields, and it starts
 * as a direct session). Used for folder starts and for handing comments to a new agent; a start at the
 * project root uses `createProjectDraft` instead.
 *
 * Registers the full HTTP response (which includes `draftConfig`) with the store before returning, so the
 * composer does not mount from the narrower `session:created` snapshot. Does not navigate or activate.
 */
export async function createProjectDirectDraft(api: ApiInstance, projectId: string, dir = ""): Promise<Session> {
  const s = await api.createDraftSession({
    target: "direct",
    projectId,
    type: "agent",
    draftConfig: { entryPoint: "tab", channel: "json", ...(dir ? { dir } : {}) },
  });
  useServerStore.getState().applySessionCreated(s);
  return s;
}

/** A project's root opens the full screen; a folder or a worktree opens a draft tab in place. */
export const opensFullScreen = (base: BaseRef): boolean => base.kind === "project" && !base.dir;

/** A project draft that will run in the project folder itself (the sidebar lists it with direct agents). */
export const isDirectDraft = (s: Session): boolean => s.draftConfig?.entryPoint === "direct" && !s.draftConfig.useWorktree;

/** The existing worktree a full-screen draft has selected, if any. */
export function draftWorktreeId(s: Session): string | undefined {
  const c = s.draftConfig;
  return c && c.entryPoint !== "tab" && c.useWorktree && c.worktreeChoice === "existing" ? c.existingWorktreeId : undefined;
}

/** The place a full-screen draft stands for: its selected worktree, else its project. */
export function draftBase(s: Session): BaseRef | null {
  const worktreeId = draftWorktreeId(s);
  if (worktreeId) return { kind: "worktree", id: worktreeId, dir: "" };
  return s.projectId ? { kind: "project", id: s.projectId, dir: "" } : null;
}

/** Where discarding a full-screen draft returns to: its space, worktree or project. */
export function draftHomePath(s: Session | undefined): string {
  if (!s) return "/";
  const spaceId = s.draftConfig?.spaceId;
  if (spaceId) return pathForBase({ kind: "space", id: spaceId, dir: "" });
  const base = draftBase(s);
  return base ? pathForBase(base) : "/";
}

export interface ProjectDraftDefaults {
  /** Preselects "Use worktree". Always off for a project that isn't a git repo. */
  useWorktree: boolean;
  /** Preselects "Existing" and this worktree. */
  existingWorktreeId?: string;
  spaceId?: string;
}

/**
 * A DRAFT on the full new-agent screen for a project. Every project-level start opens this one screen;
 * only the preselection differs. Nothing is created until Start, so an abandoned draft leaves no
 * worktree behind. Registers the draft with the store and does NOT navigate.
 */
export async function createProjectDraft(api: ApiInstance, projectId: string, defaults: ProjectDraftDefaults): Promise<Session> {
  const { existingWorktreeId, spaceId } = defaults;
  const isGit = useServerStore.getState().projects.find((p) => p.id === projectId)?.isGit !== false;
  const useWorktree = isGit && defaults.useWorktree;
  const s = await api.createDraftSession({
    target: "direct",
    projectId,
    type: "agent",
    draftConfig: {
      entryPoint: "direct",
      channel: "json",
      useWorktree,
      ...(useWorktree ? { worktreeChoice: existingWorktreeId ? "existing" : "new" } : {}),
      ...(useWorktree && existingWorktreeId ? { existingWorktreeId } : {}),
      ...(spaceId ? { spaceId } : {}),
    },
  });
  useServerStore.getState().applySessionCreated(s);
  return s;
}

/** The full screen with a new worktree preselected ("Agent in worktree"). */
export function createProjectWorktreeDraft(api: ApiInstance, projectId: string): Promise<Session> {
  return createProjectDraft(api, projectId, { useWorktree: true });
}

/** A "new tab" in a project, worktree or folder: a draft agent in that place, shown as a composer. */
export async function createTabDraft(
  api: ApiInstance,
  base: BaseRef & { kind: "project" | "worktree" },
): Promise<Session> {
  if (base.kind === "project") return createProjectDirectDraft(api, base.id, base.dir);
  const s = await api.createDraftSession({
    target: "worktree",
    worktreeId: base.id,
    type: "agent",
    draftConfig: { entryPoint: "tab", ...(base.dir ? { dir: base.dir } : {}) },
  });
  useServerStore.getState().applySessionCreated(s);
  return s;
}

/** Open the draft tab/screen for a new agent, pre-selecting the given base (or Vibe/space). */
export async function openNewAgentDraft(api: ApiInstance, request: NewAgentDraftRequest): Promise<Session | null> {
  const { base } = request;
  if (base.kind === "vibe") {
    openBase(base);
    return null;
  }
  try {
    const spaceId = request.spaceId ?? (base.kind === "space" ? base.id : undefined);
    if (base.kind === "space" || !base.id) {
      const s = await api.createDraftSession({
        target: "global",
        type: "agent",
        draftConfig: { entryPoint: "global", ...(spaceId ? { spaceId } : {}) },
      });
      useServerStore.getState().applySessionCreated(s);
      openAgent(s.id);
      return s;
    }
    // A project (not one of its folders) gets the full screen; "in folder…" starts with the worktree off.
    if (opensFullScreen(base)) {
      const s = await createProjectDraft(api, base.id, {
        useWorktree: request.useWorktree ?? !request.anotherFolder,
        ...(request.existingWorktreeId ? { existingWorktreeId: request.existingWorktreeId } : {}),
        ...(spaceId ? { spaceId } : {}),
      });
      if (request.anotherFolder) markDraftAnotherFolder(s.id);
      openAgent(s.id);
      return s;
    }
    const s = await createTabDraft(api, { ...base, kind: base.kind });
    if (request.anotherFolder) markDraftAnotherFolder(s.id);
    openAgent(s.id);
    return s;
  } catch (err) {
    showToast(apiErrorText(err, "Couldn't open a new agent."));
    return null;
  }
}
