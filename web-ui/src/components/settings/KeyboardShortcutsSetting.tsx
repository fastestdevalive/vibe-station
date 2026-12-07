import { KeyboardShortcutsList } from "@/components/layout/KeyboardShortcutsDialog";
import { SectionHeader } from "./SectionHeader";

/** Settings › Keyboard shortcuts: the same reference the dialog shows, inline. */
export function KeyboardShortcutsSetting() {
  return (
    <div>
      <SectionHeader title="Keyboard shortcuts" description="Shortcuts available across the app." />
      <KeyboardShortcutsList />
    </div>
  );
}
