import { useEffect, useState } from "react";
import { KeyboardShortcutsList } from "@/components/layout/KeyboardShortcutsDialog";
import { useWorkspaceStore } from "@/hooks/useStore";
import { formatShortcut } from "@/lib/shortcuts";
import { SectionHeader } from "./SectionHeader";
import { SettingsRow } from "./SettingsRow";

const MODIFIER_KEYS = new Set(["Control", "Meta", "Alt", "Shift", "AltGraph"]);

/** Record the next chord for "Add to space". Needs ⌘ or Ctrl so a terminal still passes it through. */
function RebindAddToSpace() {
  const override = useWorkspaceStore((s) => s.shortcutOverrides.addToSpace);
  const setOverride = useWorkspaceStore((s) => s.setShortcutOverride);
  const [recording, setRecording] = useState(false);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") return setRecording(false);
      if (MODIFIER_KEYS.has(e.key) || !(e.ctrlKey || e.metaKey)) return;
      setOverride("addToSpace", {
        code: e.code,
        ctrl: e.ctrlKey,
        meta: e.metaKey,
        alt: e.altKey,
        shift: e.shiftKey,
      });
      setRecording(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, setOverride]);

  return (
    <SettingsRow
      label="Add to space"
      description={recording ? "Press the new shortcut (with ⌘ or Ctrl). Esc cancels." : formatShortcut("addToSpace")}
      control={
        <span style={{ display: "inline-flex", gap: "var(--space-2)" }}>
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => setRecording((r) => !r)}>
            {recording ? "Cancel" : "Change"}
          </button>
          {override && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setOverride("addToSpace", null)}>
              Reset
            </button>
          )}
        </span>
      }
    />
  );
}

/** Settings › Keyboard shortcuts: the same reference the dialog shows, plus the rebindable chord. */
export function KeyboardShortcutsSetting() {
  return (
    <div>
      <SectionHeader title="Keyboard shortcuts" description="Shortcuts available across the app." />
      <RebindAddToSpace />
      <KeyboardShortcutsList />
    </div>
  );
}
