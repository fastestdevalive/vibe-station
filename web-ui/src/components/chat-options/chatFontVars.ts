/**
 * The chat font-size control ("Text size" in Chat options) rescales the --font-size-* tokens per pane. ChatPane
 * applies them to its own subtree; the Chat options menu is portaled outside that subtree, so it applies the SAME
 * values to itself (one source) and its text scales with the control like the rest of the chat.
 */
export const CHAT_FONT_BASE_PX: Record<string, number> = {
  "--font-size-xs": 11,
  "--font-size-sm": 12,
  "--font-size-code": 13, // monospace text (code blocks, tool output) in chat
  "--font-size-lg": 16,
  "--font-size-xl": 18,
  "--font-size-2xl": 22,
  "--font-size-3xl": 28,
};

/** Chat prose base on phones (<=640px) — the iOS no-zoom floor. */
export const PHONE_CHAT_BASE_PX = 16;
/** Mirrors `--fs-body-sans` in tokens.css (re-declared scaled on the pane). */
export const CHAT_BODY_SANS_PX = 14;

/** The scaled custom properties for a chat font scale (what ChatPane sets inline). */
export function chatFontVars(scale: number, isPhone: boolean): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [name, base] of Object.entries(CHAT_FONT_BASE_PX)) {
    vars[name] = `${Math.round(base * scale)}px`;
  }
  vars["--fs-body-sans"] = `${Math.round(CHAT_BODY_SANS_PX * scale)}px`;
  vars["--font-size-base"] = isPhone ? `${Math.round(PHONE_CHAT_BASE_PX * scale)}px` : "var(--fs-body-sans)";
  return vars;
}
