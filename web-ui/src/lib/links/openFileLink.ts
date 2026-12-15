import { ApiError } from "../../api/errors";
import type { FileScope } from "../../api/types";
import { useWorkspaceStore } from "../../hooks/useStore";
import { beginOpen, focusContext } from "./focusContext";
import { emitLinkNotice } from "./linkNotice";
import type { FileTarget, LinkContext } from "./types";

export async function openFileLink(t: FileTarget, ctx: LinkContext): Promise<void> {
  if (!ctx.api || !ctx.contextId) {
    emitLinkNotice("Can't open files here");
    return;
  }

  const id = t.worktreeId ?? ctx.contextId;
  const scope: FileScope = t.worktreeId ? "worktree" : ctx.scope;
  const cwd = ctx.fileDir ?? ctx.cwd;

  const token = beginOpen();

  let res;
  try {
    res = await ctx.api.resolveLink(id, { path: t.path, ...(cwd ? { cwd } : {}) }, scope);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      emitLinkNotice(scope === "worktree" ? "This worktree no longer exists" : "This project no longer exists");
    } else {
      emitLinkNotice("Could not open file");
    }
    return;
  }

  if (res.status === "not_found") {
    emitLinkNotice("File not found");
    return;
  }
  if (res.status === "outside") {
    emitLinkNotice("Outside this worktree and not a registered artifact");
    return;
  }

  // Found
  // A registered artifact outside the root opens under its canonical absolute path (the artifact tab key).
  const rel = res.status === "artifact" ? res.path : res.rel;
  const write = (o: { activate: boolean }) => {
    const store = useWorkspaceStore.getState();
    if (t.line != null) {
      store.setActiveFilePathAtLine(id, rel, t.line, undefined, {
        scope,
        ...o,
        ...(t.endLine != null ? { endLine: t.endLine } : {}),
      });
    } else {
      store.openFileTabNew(id, rel, { scope, ...o });
    }
  };

  // A folder reveals and expands in that context's tree (root: just open the tree).
  if (res.status === "ok" && res.kind === "dir") {
    const dir = res.rel;
    await focusContext({
      id,
      scope,
      sessionId: ctx.sessionId,
      token,
      tab: "files",
      write: (o) => useWorkspaceStore.getState().requestTreeReveal(id, dir, { visible: o.activate }),
    });
    return;
  }

  await focusContext({ id, scope, sessionId: ctx.sessionId, token, tab: "files", write });
}
