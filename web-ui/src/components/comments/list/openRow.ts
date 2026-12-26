import type { CommentThread, TargetKind } from "@/api/types";
import { isToolPanelShown } from "@/lib/toolsPaneView";
import { checkoutOf } from "@/hooks/contentBridge";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { useDevicesStore } from "@/store/devicesStore";
import { useCommentFocus } from "../data/commentFocus";
import { jumpToComment, uncover } from "../data/commentJump";
import { surfaceKind } from "../data/surfaceKinds";
import type { Unfinished } from "../data/unfinished";
import { useCommentsListStore } from "../data/useCommentsListStore";

interface Opts {
  isMobile: boolean;
}

/** Make room for the thread's tab: leave full screen, and on a phone get the list out of the way. */
function prepare(scopeId: string, kind: TargetKind | "unknown", { isMobile }: Opts): void {
  if (isMobile) useCommentsListStore.getState().patch(scopeId, { open: false });
  if (document.fullscreenElement) void document.exitFullscreen?.();
  if (useDevicesStore.getState().surfaceId) useDevicesStore.getState().setSurface(null);
  if (!isMobile) return;
  const ws = useWorkspaceStore.getState();
  if (kind === "text" || kind === "video") {
    // A file, report or video opens in the tools pane: show it there, without its file list over it.
    ws.revealToolsPane(scopeId, "files");
    useWorkspaceStore.getState().closeFilesLeftPane(scopeId);
  } else if (kind === "device" && isToolPanelShown(ws)) {
    ws.toggleToolPanel();
  }
}

/** Show a comment's thread box at its spot. */
export function openRow(thread: CommentThread, opts: Opts): void {
  useCommentsListStore.getState().patch(thread.scopeId, {
    returnRow: thread.id,
    ...(thread.resolvedAt ? { showResolved: true } : {}),
  });
  prepare(thread.scopeId, thread.target.kind, opts);
  jumpToComment(thread);
}

/** Continue an unfinished comment where it was being written. */
export function openUnfinished(u: Unfinished, opts: Opts): void {
  if (u.target.kind === "unknown") return;
  uncover(u.scopeId);
  prepare(u.scopeId, u.target.kind, opts);
  const scopeKind = checkoutOf(u.scopeId).kind === "project" ? "project" : "worktree";
  const pseudo: CommentThread = {
    id: u.id,
    scopeKind,
    scopeId: u.scopeId,
    number: 0,
    key: u.key,
    target: u.target,
    anchor: { state: "anchored" },
    messages: [],
    createdAt: "",
    updatedAt: "",
  };
  surfaceKind(u.target.kind)?.open(pseudo);
  if (u.target.kind === "device") {
    useDeviceUiStore.setState({ resumeId: u.id, askedScope: { scopeKind, scopeId: u.scopeId } });
  } else {
    useCommentFocus.getState().resumeUnfinished(u.id);
  }
}
