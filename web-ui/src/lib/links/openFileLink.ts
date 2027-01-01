import { ApiError } from "../../api/errors";
import type { FileScope } from "../../api/types";
import { withoutStoreFileOpen } from "../../hooks/contentBridge";
import { leavingMap } from "../../components/map/openFromMap";
import { useWorkspaceStore } from "../../hooks/useStore";
import { fileTab } from "../baseLayout";
import { pathForBase } from "../baseRoutes";
import { openContent } from "../openContent";
import { isSplitContent, useToolsBaseStore } from "../toolsPaneView";
import { beginOpen, focusContext, isSuperseded } from "./focusContext";
import { navigateTo } from "./linkNavigator";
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
      // For a Vibe it can also be only the folder that is gone.
      emitLinkNotice(scope === "vibe" ? "This Vibe’s folder isn’t available" : `This ${scope} no longer exists`);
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
    emitLinkNotice(`Outside this ${scope === "vibe" ? "Vibe’s folder" : "worktree"} and not a registered artifact`);
    return;
  }

  const leaving = leavingMap();
  if (leaving && (!(await leaving) || isSuperseded(token))) return;

  const currentBase = useToolsBaseStore.getState().base;
  const canOpenSplit =
    isSplitContent() &&
    (!currentBase ||
      currentBase.kind === "space" ||
      currentBase.kind === "vibe" ||
      (currentBase.kind === scope && currentBase.id === id));

  // A folder reveals and expands in that context's tree (or navigates to the folder base in split layouts).
  if (res.status === "ok" && res.kind === "dir") {
    const dir = res.rel;
    // A Vibe's route has no folder part: its tree reveals the folder instead.
    if (canOpenSplit && scope !== "vibe") {
      if (isSuperseded(token)) return;
      if (!navigateTo(pathForBase({ kind: scope, id, dir }))) emitLinkNotice("Could not open link");
      return;
    }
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

  if (canOpenSplit) {
    if (isSuperseded(token)) return;
    if (t.line != null) withoutStoreFileOpen(() => write({ activate: true }));
    openContent(fileTab({ kind: scope, id }, rel), { pin: true });
    return;
  }

  await focusContext({ id, scope, sessionId: ctx.sessionId, token, tab: "files", write });
}
