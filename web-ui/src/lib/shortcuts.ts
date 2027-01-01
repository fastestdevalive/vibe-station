/**
 * Chord table. The key handler dispatches it, and the xterm passthrough asks `isAppChord`.
 * User overrides live in `useStore.shortcutOverrides`.
 */
import type { CommandId } from "@/lib/commands";
import { useWorkspaceStore } from "@/hooks/useStore";

/** One key combination. `key` matches `e.key` (layout aware); `code` matches `e.code` (Option-safe). */
export interface Chord {
  key?: string;
  code?: string;
  /** ⌘ or Ctrl. */
  mod?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  alt?: boolean;
  shift?: boolean;
}

interface Shortcut {
  /** First chord is the one shown in hints. */
  mac: Chord[];
  other: Chord[];
  /** false: a focused terminal keeps the key (it still reaches the PTY). */
  inTerminal?: false;
}

const both = (...chords: Chord[]) => ({ mac: chords, other: chords });
const altN = (shift: boolean): Chord => ({ code: "KeyN", alt: true, shift });

/** Default chords per command. */
export const SHORTCUTS: Record<CommandId, Shortcut> = {
  quickOpen: both({ key: "p", mod: true }),
  commandPalette: both({ key: "p", mod: true, shift: true }),
  searchInFiles: both({ key: "f", mod: true, shift: true }),
  saveSpace: both({ key: "s", mod: true, shift: true }),
  addToSpace: { mac: [{ code: "KeyA", ctrl: true, meta: true }], other: [{ code: "KeyA", ctrl: true, alt: true }] },
  toggleTerminal: {
    mac: [{ key: "z", ctrl: true, shift: true }, { key: "z", mod: true, shift: true }],
    other: [{ key: "z", mod: true, shift: true }],
  },
  splitRight: both({ code: "Backslash", mod: true, alt: true }),
  splitDown: both({ code: "Backslash", mod: true, alt: true, shift: true }),
  hidePanel: both({ key: "b", mod: true }),
  toggleTools: both({ key: "\\", mod: true }),
  toggleFileTree: both({ key: "e", mod: true }),
  toggleToolSplit: both({ key: "/", mod: true }),
  toggleMapView: both({ code: "KeyY", mod: true, shift: true }),
  findInChat: { ...both({ key: "f", mod: true }), inTerminal: false },
  newAgent: {
    mac: [{ code: "KeyG", mod: true, shift: true }, altN(false)],
    other: [{ code: "KeyG", mod: true, shift: true }, altN(false)],
  },
  newWorktree: {
    mac: [{ code: "KeyM", mod: true, shift: true }, altN(true)],
    other: [{ code: "KeyM", mod: true, shift: true }, altN(true)],
  },
};

/** True on Apple platforms. */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return true;
  return /Mac|iPhone|iPod|iPad/i.test(navigator.platform || navigator.userAgent);
}

function chordsFor(id: CommandId, mac: boolean): Chord[] {
  const override = useWorkspaceStore.getState().shortcutOverrides[id];
  if (override) return [override];
  return SHORTCUTS[id][mac ? "mac" : "other"];
}

/** Whether a keyboard event is exactly this chord. */
export function matchesChord(e: KeyboardEvent, c: Chord): boolean {
  if (c.mod) {
    if (!e.metaKey && !e.ctrlKey) return false;
  } else if (e.ctrlKey !== !!c.ctrl || e.metaKey !== !!c.meta) return false;
  if (e.altKey !== !!c.alt || e.shiftKey !== !!c.shift) return false;
  // AltGr reports as Ctrl+Alt on Windows/Linux: typing a character is not a chord.
  if (c.alt && e.getModifierState?.("AltGraph")) return false;
  return c.code ? e.code === c.code : e.key.toLowerCase() === c.key;
}

/** The command this key event triggers, or null. */
export function matchShortcut(e: KeyboardEvent, mac = isMacPlatform()): CommandId | null {
  const ids = Object.keys(SHORTCUTS) as CommandId[];
  return ids.find((id) => chordsFor(id, mac).some((c) => matchesChord(e, c))) ?? null;
}

/** True when a focused terminal must let this key through to the app (bare-Alt chords stay in the PTY). */
export function isAppChord(e: KeyboardEvent, mac = isMacPlatform()): boolean {
  if (!e.metaKey && !e.ctrlKey) return false;
  const id = matchShortcut(e, mac);
  return id !== null && SHORTCUTS[id].inTerminal !== false;
}

const CODE_LABEL: Record<string, string> = { Backslash: "\\", Slash: "/" };

/** Hint text for a command: "⇧⌘S" on Mac, "Ctrl+Shift+S" elsewhere. */
export function formatShortcut(id: CommandId, mac = isMacPlatform()): string {
  const c = chordsFor(id, mac)[0];
  if (!c) return "";
  const raw = c.code ? (CODE_LABEL[c.code] ?? c.code.replace(/^(Key|Digit)/, "")) : (c.key ?? "");
  const key = raw.length === 1 ? raw.toUpperCase() : raw;
  if (mac) {
    return `${c.ctrl ? "⌃" : ""}${c.shift ? "⇧" : ""}${c.alt ? "⌥" : ""}${c.mod || c.meta ? "⌘" : ""}${key}`;
  }
  return [c.mod || c.ctrl ? "Ctrl" : null, c.meta ? "Meta" : null, c.alt ? "Alt" : null, c.shift ? "Shift" : null, key]
    .filter(Boolean)
    .join("+");
}
