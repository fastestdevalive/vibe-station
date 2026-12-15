/**
 * Open a URL outside the app: the system browser inside the Tauri shell, a new
 * tab in a regular browser. Only http:, https: and mailto: URLs are opened;
 * anything else (javascript:, file:, data:, unparsable) is silently rejected.
 */
import { openExternal as openExternalUnchecked } from "./links/openExternal";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Protocol-checked wrapper over the link layer's `openExternal` (single Tauri/browser open path). */
export function openExternal(url: string): void {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return;
  }
  if (!ALLOWED_PROTOCOLS.has(protocol)) return;
  openExternalUnchecked(url);
}
