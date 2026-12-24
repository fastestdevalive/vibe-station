import { formatShortcut } from "@/lib/shortcuts";

/** Hint text for button titles and menu `kbd`s, per platform and honouring rebinds. */
export function shortcutHints() {
  return {
    terminal: formatShortcut("toggleTerminal"),
    quickOpen: formatShortcut("quickOpen"),
    toolPane: formatShortcut("toggleTools"),
    fileTreeToggle: formatShortcut("toggleFileTree"),
    splitToggle: formatShortcut("toggleToolSplit"),
    find: formatShortcut("findInChat"),
    hidePanel: formatShortcut("hidePanel"),
    saveSpace: formatShortcut("saveSpace"),
    addToSpace: formatShortcut("addToSpace"),
    splitRight: formatShortcut("splitRight"),
    splitDown: formatShortcut("splitDown"),
  };
}
