/** Contract for the app-level dialogs hosted by `<AppDialogs>`. */
import type { NewSpaceMember } from "@/api/types";
import type { BaseRef } from "@/lib/baseLayout";
import { useWorkspaceStore } from "@/hooks/useStore";

/** The one open dialog. */
export type AppDialogRequest =
  /** Save the layout on screen (`base`) as a space. */
  | { kind: "save-space"; base: BaseRef }
  /** New space from `members`, or rename/re-icon `spaceId`. */
  | { kind: "space-name"; spaceId?: string; members?: NewSpaceMember[] }
  | { kind: "add-agents"; spaceId: string }
  /** A terminal in a space: ask which place it runs in. */
  | { kind: "space-terminal"; spaceId: string; placeInGroup?: string }
  | { kind: "new-vibe" }
  | { kind: "rename-session"; sessionId: string };

/** Open a dialog (replaces any open one). */
export function openAppDialog(dialog: AppDialogRequest): void {
  useWorkspaceStore.getState().setAppDialog(dialog);
}

/** Close the open dialog. */
export function closeAppDialog(): void {
  useWorkspaceStore.getState().setAppDialog(null);
}
