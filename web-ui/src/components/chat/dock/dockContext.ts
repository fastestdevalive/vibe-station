import { createContext, useContext } from "react";
import type { DockRowId } from "./DockRow";

export interface ChatDockContextValue {
  /** The one open dock row, or null. */
  openId: DockRowId | null;
  setOpenId: (id: DockRowId | null) => void;
  /** Hand focus back to the composer (a row with nothing left to focus, e.g. after the last detach). */
  focusComposer?: () => void;
}

/** null outside a `ChatDock`: `DockRow` then keeps its own open state. */
export const ChatDockContext = createContext<ChatDockContextValue | null>(null);

export function useChatDock(): ChatDockContextValue | null {
  return useContext(ChatDockContext);
}
