import { isBotKey } from "@/components/vibes/VibeAvatar";
import { LINE_ART } from "@/components/vibes/vibeLines";

/** A Vibe's line colour, the one its avatar is drawn in. */
export function vibeColorCss(icon: string | undefined): string {
  return icon && isBotKey(icon) ? `var(--vibe-line-${LINE_ART[icon].color})` : "var(--fg-muted)";
}
