import { describe, expect, it } from "vitest";
import { formatShortcut, isAppChord, matchShortcut } from "./shortcuts";

const ev = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

describe("shortcuts", () => {
  it("keeps the chords the xterm passthrough lets through today", () => {
    for (const key of ["p", "b", "e", "\\", "/"]) expect(isAppChord(ev({ key, ctrlKey: true }), false)).toBe(true);
    for (const key of ["F", "P", "Z"]) {
      expect(isAppChord(ev({ key, ctrlKey: true, shiftKey: true }), false)).toBe(true);
    }
    for (const code of ["KeyG", "KeyM"]) {
      expect(isAppChord(ev({ key: "X", code, ctrlKey: true, shiftKey: true }), false)).toBe(true);
    }
  });

  it("leaves terminal keys alone", () => {
    expect(isAppChord(ev({ key: "c", ctrlKey: true }), false)).toBe(false);
    expect(isAppChord(ev({ key: "f", ctrlKey: true }), false)).toBe(false);
    expect(isAppChord(ev({ key: "n", code: "KeyN", altKey: true }), false)).toBe(false);
  });

  it("matches add-to-space per platform and ignores AltGraph", () => {
    expect(matchShortcut(ev({ code: "KeyA", key: "a", ctrlKey: true, metaKey: true }), true)).toBe("addToSpace");
    expect(matchShortcut(ev({ code: "KeyA", key: "a", ctrlKey: true, altKey: true }), false)).toBe("addToSpace");
    const altGr = ev({ code: "KeyA", key: "ą", ctrlKey: true, altKey: true, modifierAltGraph: true });
    expect(matchShortcut(altGr, false)).toBeNull();
  });

  it("formats hints", () => {
    expect(formatShortcut("splitDown", true)).toBe("⇧⌥⌘\\");
    expect(formatShortcut("toggleTerminal", true)).toBe("⌃⇧Z");
    expect(formatShortcut("saveSpace", false)).toBe("Ctrl+Shift+S");
  });
});
