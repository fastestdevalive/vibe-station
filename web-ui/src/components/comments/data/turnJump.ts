import { create } from "zustand";
import { openSession } from "@/lib/baseRoutes";
import { useWorkspaceStore } from "@/hooks/useStore";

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
  // A maximised tools pane would hide the chat we are going to.
  const ui = useWorkspaceStore.getState();
  if (ui.workspacePaneFullscreen) ui.setWorkspacePaneFullscreen(null);
  openSession(sessionId);
  useTurnJumpStore.setState({ request: { sessionId, turnId, seq, at: Date.now() } });
}
