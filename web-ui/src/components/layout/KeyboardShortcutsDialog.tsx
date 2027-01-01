import { Fragment } from "react";
import { Dialog } from "@/components/dialogs/Dialog";
import { useWorkspaceStore } from "@/hooks/useStore";
import type { CommandId } from "@/lib/commands";
import { formatShortcut } from "@/lib/shortcuts";
import "@/styles/keyboard-shortcuts-dialog.css";

interface KeyboardShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
}

interface ShortcutDef {
  keys: string[];
  action: string;
}

/** A row whose chord comes from the shortcut table (per platform, rebindable). */
const cmd = (id: CommandId, action: string): ShortcutDef => ({ keys: [formatShortcut(id)], action });

interface ShortcutGroup {
  title: string;
  shortcuts: ShortcutDef[];
}

/** True on macOS so we can show ⌘/⌥ glyphs instead of Ctrl/Alt. */
function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPod|iPad/i.test(navigator.platform ?? navigator.userAgent);
}

/** Render a shortcut as its platform-aware key combos. */
function KeyCombo({ combo }: { combo: string }) {
  const mac = isMac();
  const modMap: Record<string, string> = mac
    ? { Ctrl: "⌘", Shift: "⇧", Alt: "⌥", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" }
    : { Cmd: "Ctrl", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
  const parts = (combo === "+" ? [combo] : combo.split("+")).map((part) => modMap[part] ?? part);
  return (
    <span className="shortcut-dialog__combo-parts">
      {parts.map((part, i) => (
        <span key={i} className="shortcut-dialog__combo-part">
          {i > 0 && <span className="shortcut-dialog__combo-sep">+</span>}
          <kbd className="shortcut-dialog__kbd">{part}</kbd>
        </span>
      ))}
    </span>
  );
}

/** Built at render so rebinding shows up. */
const shortcutGroups = (): ShortcutGroup[] => [
  {
    title: "Navigation",
    shortcuts: [
      cmd("quickOpen", "Quick-open files"),
      cmd("commandPalette", "Commands"),
      cmd("searchInFiles", "Search tab"),
    ],
  },
  {
    title: "Layout",
    shortcuts: [
      cmd("hidePanel", "Toggle sidebar panel"),
      cmd("toggleTools", "Toggle tool panel"),
      cmd("toggleFileTree", "Toggle file tree"),
      cmd("toggleToolSplit", "Toggle split orientation"),
      cmd("toggleTerminal", "Toggle terminal"),
      cmd("splitRight", "Split right"),
      cmd("splitDown", "Split down"),
      cmd("toggleMapView", "Switch between Tabs and Map"),
      { keys: ["Alt+D"], action: "Jump to file diff" },
      { keys: ["Alt+Shift+D"], action: "Toggle inline/side-by-side diff" },
      { keys: ["Alt+H"], action: "Expand/collapse diff hunk" },
    ],
  },
  {
    title: "Agents & Worktrees",
    shortcuts: [
      { keys: ["Alt+N"], action: "New agent" },
      { keys: ["Alt+Shift+N"], action: "New worktree" },
      cmd("newAgent", "New agent"),
      cmd("newWorktree", "New worktree"),
      { keys: ["Alt+ArrowUp", "Alt+ArrowDown"], action: "Move the focused sidebar row" },
      { keys: ["F2"], action: "Rename the focused sidebar row" },
    ],
  },
  {
    title: "Map (with the map focused)",
    shortcuts: [
      { keys: ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"], action: "Move between agents" },
      { keys: ["Enter"], action: "Open the focused agent or place" },
      { keys: ["/"], action: "Find on the map" },
      { keys: ["F"], action: "Fit the map" },
      { keys: ["+", "-"], action: "Zoom" },
      { keys: ["Esc"], action: "Back to the map from an agent or place" },
    ],
  },
  {
    title: "Spaces",
    shortcuts: [cmd("saveSpace", "Save layout as space"), cmd("addToSpace", "Add to space")],
  },
  {
    title: "Rich Chat",
    shortcuts: [
      { keys: ["Alt+ArrowUp"], action: "Previous turn" },
      { keys: ["Alt+ArrowDown"], action: "Next turn" },
      { keys: ["Ctrl+F"], action: "Find in chat" },
      { keys: ["Enter", "Shift+Enter"], action: "Next / previous match" },
      { keys: ["Alt+Enter"], action: "List matches" },
      { keys: ["F3", "Shift+F3"], action: "Next / previous match (Windows, Linux)" },
    ],
  },
  {
    title: "Review",
    shortcuts: [
      { keys: ["C"], action: "Comment on the selection or the focused gutter +" },
      { keys: ["C"], action: "Comment mode on or off on a video or a device screen" },
      { keys: ["Ctrl+Enter"], action: "Add the comment" },
      { keys: ["Esc"], action: "Cancel the comment (asks before discarding text)" },
      { keys: ["Esc"], action: "Close the send picker, then the expanded comments tray" },
    ],
  },
  {
    title: "Artifacts list",
    shortcuts: [
      { keys: ["Enter"], action: "Open the focused artifact" },
      { keys: ["p"], action: "Pin or unpin the focused artifact" },
    ],
  },
];

/** The shortcut reference itself, shared by the dialog and Settings › Keyboard shortcuts. */
export function KeyboardShortcutsList() {
  useWorkspaceStore((s) => s.shortcutOverrides); // re-render on rebind
  return (
    <div className="shortcut-dialog__groups">
      {shortcutGroups().map((group) => (
        <Fragment key={group.title}>
          <div className="shortcut-dialog__group-title">{group.title}</div>
          <table className="shortcut-dialog__table">
            <tbody>
              {group.shortcuts.map((sc, i) => (
                <tr key={i}>
                  <td className="shortcut-dialog__action">{sc.action}</td>
                  <td className="shortcut-dialog__keys">
                    <span className="shortcut-dialog__combo-list">
                      {sc.keys.map((k) => (
                        <KeyCombo key={k} combo={k} />
                      ))}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Fragment>
      ))}
    </div>
  );
}

export function KeyboardShortcutsDialog({ open, onClose }: KeyboardShortcutsDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Keyboard shortcuts"
      cardClassName="dialog-card--shortcuts"
    >
      <KeyboardShortcutsList />
    </Dialog>
  );
}
