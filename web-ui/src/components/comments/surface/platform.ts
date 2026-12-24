import { isMacPlatform } from "@/lib/shortcuts";

export const isMac = isMacPlatform;
/** The hint under a field: `⌘↵` / `Ctrl ↵`. */
export const submitKeys = () => (isMacPlatform() ? "⌘↵" : "Ctrl ↵");
