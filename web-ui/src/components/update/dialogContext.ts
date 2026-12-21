import type { ReactNode } from "react";
import type { OpenDownloadedAction, UpdateStatus } from "@/api/types";
import type { ActionHandlers } from "./ActionButtons";
import type { ActionId, ActionModel } from "./updateActions";
import type { DaemonRestart } from "./useDaemonRestart";

/** What the dialog hands to each state view: the snapshot, flags and actions. */
export interface DialogCtx {
  status: UpdateStatus;
  /** Buttons and links for this state (`updateActions`), and what each does here. */
  model: ActionModel;
  handlers: ActionHandlers;
  /** The action whose request is running (busy label + disabled buttons). */
  pending: ActionId | null;
  canInstall: boolean;
  /** Mobile may start a package-only download (true whenever `canInstall` is). */
  canDownload: boolean;
  /** Viewer is on the host: Install / Show are offered. */
  canOpen: boolean;
  /** An open/reveal of the downloaded package is in flight. */
  opening: OpenDownloadedAction | null;
  /** The last successful open/reveal (drives the "Opened on the host" notice). */
  opened: OpenDownloadedAction | null;
  /** The recorded download can no longer be opened; offer Download again. */
  openFailed: boolean;
  /** An install/skip request is in flight. */
  busy: boolean;
  cancelling: boolean;
  copiedCommand: boolean;
  /** The install this tab was watching vanished without a result: another client cancelled it. */
  cancelledElsewhere: boolean;
  restart: DaemonRestart;
  onClose: () => void;
  onUpdateNow: () => void;
  onCopyCommand: (cmd: string) => void;
}

/** One dialog state: its body, and the footer buttons. */
export interface DialogView {
  body: ReactNode;
  footer: ReactNode;
}
