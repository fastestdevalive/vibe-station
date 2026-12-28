import { create } from "zustand";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import type { BaseRef } from "@/lib/baseLayout";
import { apiErrorText } from "@/lib/apiErrorText";
import { openBase, openSession } from "@/lib/baseRoutes";
import { showToast } from "@/lib/toast";
import { useServerStore } from "@/hooks/useServerStore";

const anotherFolderDrafts = new Set<string>();

/** Every draft opened with "New agent in folder…". Reactive, because the daemon's push can mount the
 *  composer before the create call returns and the draft gets marked. */
export const useFolderPickDrafts = create<{ ids: ReadonlySet<string> }>(() => ({ ids: new Set() }));

/** Mark a draft so `WhereField` opens in "Another folder…" typing mode on mount. */
export function markDraftAnotherFolder(sessionId: string): void {
  anotherFolderDrafts.add(sessionId);
  useFolderPickDrafts.setState((s) => ({ ids: new Set(s.ids).add(sessionId) }));
}

/** Consume the one-shot "Another folder…" flag for a draft. */
export function consumeDraftAnotherFolder(sessionId: string | null): boolean {
  if (!sessionId) return false;
  return anotherFolderDrafts.delete(sessionId);
}

export interface NewAgentDraftRequest {
  base: BaseRef;
  anotherFolder?: boolean;
  spaceId?: string;
  useWorktree?: boolean;
}

/**
 * Create a direct-agent DRAFT (not a live agent) in a project's base
 * directory, opened as a tab in the project workspace — the shared path for
 * every "new direct agent" entry point in project scope (TabsStrip's "+",
 * ProjectHomeTab's "New direct agent" button, and the sidebar's "+" menu),
 * so they all behave identically (plan-04-tab-sidebar-ux-fixes.md items 3/4).
 *
 * `entryPoint: "tab"` tells `DraftComposer` to hide the project/worktree
 * fields (they're implied by context) and, on the daemon side, starts the
 * draft as a worktree-less direct session with no git gate — mirroring the
 * worktree-scope "+" button's existing `createDraftSession({ target:
 * "worktree", draftConfig: { entryPoint: "tab" } })` call.
 *
 * Registers the full HTTP response (which includes `draftConfig`) with the
 * store immediately, BEFORE the `session:created` WS broadcast's narrower
 * snapshot can arrive — every other draft-creation call site does this
 * (`LeftSidebar.tsx`, `DraftComposer.tsx`, the worktree "+" button above);
 * skipping it would leave `draftConfig` unset until the WS echo lands, and
 * `DraftComposer` would render the wrong composer UI in the meantime.
 *
 * The tab is derived from the session list (entryPoint "tab"), so nothing opens
 * it explicitly; this does NOT activate it (`setActiveSession`) — callers do.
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

/**
 * Create a "new agent in a new worktree" DRAFT for a project — the shared
 * path for the sidebar's project "+" → "Agent in worktree" item and
 * ProjectHomeTab's "New agent in worktree" button. No worktree exists yet:
 * the draft hangs off the project (`target: "direct"`), and the daemon
 * creates the worktree only when the draft is started
 * (`worktreeChoice: "new"`), so an abandoned draft leaves no orphan worktree.
 *
 * Like `createProjectDirectDraft`, registers the full HTTP response with the
 * store before returning, and does NOT navigate — callers route to
 * `/draft/:id` themselves.
 */
export async function createProjectWorktreeDraft(api: ApiInstance, projectId: string): Promise<Session> {
  const s = await api.createDraftSession({
    target: "direct",
    projectId,
    type: "agent",
    draftConfig: { entryPoint: "worktree", worktreeChoice: "new", channel: "json" },
  });
  useServerStore.getState().applySessionCreated(s);
  return s;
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
      openSession(s.id);
      return s;
    }
    if (base.kind === "project" && request.useWorktree) {
      const s = await createProjectWorktreeDraft(api, base.id);
      openSession(s.id);
      return s;
    }
    const s = await createTabDraft(api, { ...base, kind: base.kind });
    if (request.anotherFolder) markDraftAnotherFolder(s.id);
    openSession(s.id);
    return s;
  } catch (err) {
    showToast(apiErrorText(err, "Couldn't open a new agent."));
    return null;
  }
}
