/** "Save layout as space" for the desktop menus: an agent's ⋮ menu and every tab's menu. */
import type { BaseRef } from "@/lib/baseLayout";
import { runCommand } from "@/lib/commands";
import { shortcutHints } from "@/lib/shortcutHints";

/** null where there is no layout to save: a Vibe, or no place on screen. */
export function saveLayoutItem(base: BaseRef | null): { label: string; hint: string; run: () => void } | null {
  if (!base || base.kind === "vibe") return null;
  return {
    label: base.kind === "space" ? "Save as a new space…" : "Save layout as space…",
    hint: shortcutHints().saveSpace,
    run: () => void runCommand("saveSpace"),
  };
}
