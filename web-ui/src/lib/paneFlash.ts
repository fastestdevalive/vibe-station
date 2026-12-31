import { create } from "zustand";

/** How long a request waits for its pane to be drawn (picking an agent may change the view first). */
export const PANE_FLASH_WAIT_MS = 1500;

/** "Show me where this agent is": the sidebar asks, the split that shows the session answers (`GroupFrame`). */
export const usePaneFlash = create<{ request: { sessionId: string; at: number } | null }>(() => ({ request: null }));

export const requestPaneFlash = (sessionId: string): void =>
  usePaneFlash.setState({ request: { sessionId, at: Date.now() } });
