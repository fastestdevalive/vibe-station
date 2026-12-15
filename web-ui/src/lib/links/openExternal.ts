import { emitLinkNotice } from "./linkNotice";

export const isTauri = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type TauriInternals = {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
};

export function openExternal(url: string): void {
  if (isTauri()) {
    const t = (window as unknown as { __TAURI_INTERNALS__: TauriInternals })
      .__TAURI_INTERNALS__;
    void t
      .invoke("open_external", { url })
      .catch(() => emitLinkNotice("Could not open link"));
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer"); // synchronous: still inside the click gesture
}
