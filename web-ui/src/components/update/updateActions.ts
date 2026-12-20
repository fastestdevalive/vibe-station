import type { OpenDownloadedAction, UpdateStatus } from "@/api/types";
import { formatBytes } from "@/components/artifacts/formatBytes";
import { METHOD_LABEL } from "./methodLabel";
import {
  dialogState,
  dialogTitle,
  formatVersion,
  isKnownDownloadKind,
  isLatestSkipped,
  type DialogState,
} from "./updateView";

/**
 * What the update dialog and Settings > Updates offer for a snapshot: ONE pure
 * function, so the two surfaces can never disagree about the state or its
 * primary action. At most a primary and a secondary button; every other
 * action is a quiet text link.
 */
export type ActionId =
  | "update"
  | "download_host"
  | "install_pkg"
  | "retry"
  | "download_again"
  | "cancel"
  | "later"
  | "close"
  | "done"
  | "restart"
  | "view_release"
  | "skip"
  | "unskip"
  | "reveal";

export interface UiAction {
  id: ActionId;
  label: string;
  /** Shown while the action's request is in flight. */
  busyLabel?: string;
  /** Render as a ghost button (Cancel, Close): not the call to action. */
  quiet?: boolean;
}

export interface ActionModel {
  state: DialogState;
  /** Dialog title (the state's name). */
  title: string;
  /** One line under the headline, e.g. "You have v0.0.14-beta · macOS app (dmg)". */
  subtitle: string;
  primary?: UiAction;
  /** Only ever present together with `primary`. */
  secondary?: UiAction;
  links: UiAction[];
}

export interface ActionCaps {
  canInstall: boolean;
  canDownload: boolean;
  canOpen: boolean;
}

export interface ActionFlags {
  /** The recorded package can no longer be opened (moved, changed or deleted). */
  openFailed?: boolean;
  /** The last successful open/reveal of the downloaded package. */
  opened?: OpenDownloadedAction | null;
}

const CLOSE: UiAction = { id: "close", label: "Close", quiet: true };
const LATER: UiAction = { id: "later", label: "Later", quiet: true };

function manualActions(
  status: UpdateStatus,
  caps: ActionCaps,
  flags: ActionFlags,
): Pick<ActionModel, "primary" | "secondary" | "links"> {
  const d = status.downloaded;
  const links: UiAction[] = [];
  const onHostPackage = Boolean(d && caps.canOpen && isKnownDownloadKind(d.kind));
  if (onHostPackage && flags.openFailed) {
    return caps.canDownload
      ? { primary: { id: "download_again", label: "Download again", busyLabel: "Starting…" }, secondary: CLOSE, links }
      : { primary: CLOSE, links };
  }
  if (caps.canInstall) {
    links.push(isLatestSkipped(status) ? { id: "unskip", label: "Unskip" } : { id: "skip", label: "Skip this version" });
  }
  if (onHostPackage) {
    links.unshift({ id: "reveal", label: d!.kind === "dmg" ? "Show in Finder" : "Show in folder" });
    if (flags.opened === "install") return { primary: { id: "done", label: "Done" }, links };
    return {
      primary: { id: "install_pkg", label: "Install", busyLabel: "Opening…" },
      secondary: LATER,
      links,
    };
  }
  return { primary: CLOSE, links };
}

function availableActions(status: UpdateStatus, caps: ActionCaps): Pick<ActionModel, "primary" | "secondary" | "links"> {
  const latest = status.latest;
  const skipped = isLatestSkipped(status);
  if (caps.canInstall) {
    return {
      primary: skipped
        ? { id: "update", label: "Update anyway", busyLabel: "Starting…" }
        : { id: "update", label: "Update now", busyLabel: "Starting…" },
      secondary: LATER,
      links: latest ? [skipped ? { id: "unskip", label: "Unskip" } : { id: "skip", label: "Skip this version" }] : [],
    };
  }
  if (caps.canDownload) {
    return {
      primary: { id: "download_host", label: "Download on host", busyLabel: "Starting…" },
      secondary: CLOSE,
      links: [],
    };
  }
  return { primary: CLOSE, links: [] };
}

function subtitleFor(status: UpdateStatus, caps: ActionCaps, flags: ActionFlags, state: DialogState): string {
  const have = `You have ${formatVersion(status.current)}`;
  switch (state) {
    case "available":
      return `${have} · ${METHOD_LABEL[status.installMethod]}`;
    case "manual": {
      const d = status.downloaded;
      if (!d) return have;
      if (flags.openFailed && caps.canOpen) return "The saved file can't be opened";
      const size = d.size > 0 ? formatBytes(d.size) : "";
      return ["Downloaded and verified ✓", size].filter(Boolean).join(" · ");
    }
    case "error":
      return `${have} (unchanged)`;
    case "no_asset":
      return `${have} · ${status.platform}`;
    default:
      return "";
  }
}

/** See [`ActionModel`]. */
export function updateActions(status: UpdateStatus, caps: ActionCaps, flags: ActionFlags = {}): ActionModel {
  const state = dialogState(status);
  const base = { state, title: dialogTitle(status, flags.openFailed && caps.canOpen), subtitle: subtitleFor(status, caps, flags, state) };
  switch (state) {
    case "no_asset":
      return {
        ...base,
        primary: status.releaseUrl ? { id: "view_release", label: "View release" } : CLOSE,
        secondary: status.releaseUrl ? CLOSE : undefined,
        links: [],
      };
    case "installing":
      return {
        ...base,
        primary: status.install!.stage === "downloading" && caps.canInstall ? { id: "cancel", label: "Cancel", busyLabel: "Cancelling…", quiet: true } : CLOSE,
        links: [],
      };
    case "restart_pending":
      if (status.restartPending!.kind === "app") return { ...base, primary: { id: "done", label: "Done" }, links: [] };
      return caps.canInstall
        ? { ...base, primary: { id: "restart", label: "Restart daemon", busyLabel: "Restarting…" }, secondary: LATER, links: [] }
        : { ...base, primary: CLOSE, links: [] };
    case "done":
      return { ...base, primary: { id: "done", label: "Done" }, links: [] };
    case "error":
      return caps.canInstall
        ? { ...base, primary: { id: "retry", label: "Retry", busyLabel: "Retrying…" }, secondary: CLOSE, links: [] }
        : { ...base, primary: CLOSE, links: [] };
    case "manual":
      return { ...base, ...manualActions(status, caps, flags) };
    case "available":
      return { ...base, ...availableActions(status, caps) };
  }
}
