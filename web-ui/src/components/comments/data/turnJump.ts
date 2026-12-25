import { create } from "zustand";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { baseOfSession, openSession } from "@/lib/baseRoutes";
import { useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useDevicesStore } from "@/store/devicesStore";

/** A turn a comment asked the chat to show; its chat pane takes it (`chat/useTurnJump`). */
export interface TurnJump {
  sessionId: string;
  turnId: string;
  /** `logSeq` of the turn's user row, to load it when it is not in the window. */
  seq: number;
  at: number;
}

export const useTurnJumpStore = create<{ request: TurnJump | null }>(() => ({ request: null }));

export function jumpToTurn(sessionId: string, turnId: string, seq: number): void {
  // Whatever covers the window would hide the chat we are going to: browser fullscreen (video), a device shown
  // full screen, a maximised pane or split.
  if (document.fullscreenElement) void document.exitFullscreen();
  useDevicesStore.getState().setSurface(null);
  const session = useServerStore.getState().sessions.find((s) => s.id === sessionId);
  const base = session && baseOfSession(session);
  if (base) useBaseLayoutStore.getState().setFullscreenGroup(base, null);
  const ui = useWorkspaceStore.getState();
  if (ui.workspacePaneFullscreen) ui.setWorkspacePaneFullscreen(null);
  openSession(sessionId);
  useTurnJumpStore.setState({ request: { sessionId, turnId, seq, at: Date.now() } });
}
