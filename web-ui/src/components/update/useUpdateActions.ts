import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/api/errors";
import type { OpenDownloadedAction, UpdateStatus } from "@/api/types";
import { cancelUpdate, installUpdate, openDownloaded, skipUpdate, unskipUpdate } from "@/api/update";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import { actionErrorCopy } from "./errorRecovery";
import { refreshUpdateStatus } from "./refreshStatus";
import type { ActionId, ActionModel } from "./updateActions";

/** Open failures meaning the recorded file is gone/changed: offer Download again instead. */
const OPEN_GONE_CODES = ["download_changed", "download_missing", "no_download"];

/**
 * The request handlers shared by the update dialog and Settings > Updates:
 * install / download again, cancel, skip / unskip, and open / reveal the
 * downloaded package, with their busy flags and error copy. Every request
 * that returns a snapshot replaces the store's `status` wholesale.
 */
export function useUpdateActions() {
  const [busyKind, setBusyKind] = useState<"install" | "skip" | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [opening, setOpening] = useState<OpenDownloadedAction | null>(null);
  const [opened, setOpened] = useState<OpenDownloadedAction | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const cancelledHere = useRef(false);

  // A different file (or none): the open outcome and its error were about the old one.
  const downloadedPath = useUpdateStore((s) => s.status?.downloaded?.path);
  const downloadedSha = useUpdateStore((s) => s.status?.downloaded?.sha256);
  useEffect(() => {
    setOpenFailed(false);
    setOpened(null);
    setActionError(null);
  }, [downloadedPath, downloadedSha]);

  /** Run a request that replaces the status snapshot, surfacing its error copy. */
  const run = async (kind: "install" | "skip", request: () => Promise<UpdateStatus>, after?: () => void) => {
    setBusyKind(kind);
    setActionError(null);
    try {
      useUpdateStore.getState().setStatus(await request());
      after?.();
    } catch (err) {
      setActionError(actionErrorCopy(err));
    } finally {
      setBusyKind(null);
    }
  };

  return {
    busy: busyKind !== null,
    /** What the running request is: lets the primary button show its busy label only for an install. */
    busyKind,
    cancelling,
    opening,
    opened,
    openFailed,
    actionError,
    /** True when this tab cancelled the running install (consumed by the dialog's "cancelled elsewhere" notice). */
    cancelledHere,
    clearOpened: () => setOpened(null),
    clearError: () => setActionError(null),
    /** `force` = Download again (skip the daemon's reuse of the saved file). */
    install: (force = false) => {
      setOpened(null);
      void run("install", () => installUpdate(force ? { force: true } : undefined));
    },
    skip: (version: string, after?: () => void) => void run("skip", () => skipUpdate(version), after),
    unskip: (version: string) => void run("skip", () => unskipUpdate(version)),
    cancel: async () => {
      setCancelling(true);
      setActionError(null);
      cancelledHere.current = true;
      try {
        useUpdateStore.getState().setStatus(await cancelUpdate());
      } catch (err) {
        cancelledHere.current = false;
        setActionError(actionErrorCopy(err));
      } finally {
        setCancelling(false);
      }
    },
    open: async (action: OpenDownloadedAction) => {
      setOpening(action);
      setOpened(null);
      setOpenFailed(false);
      setActionError(null);
      try {
        await openDownloaded(action);
        setOpened(action);
      } catch (err) {
        const gone = err instanceof ApiError && OPEN_GONE_CODES.includes(err.code ?? "");
        setOpenFailed(gone);
        setActionError(actionErrorCopy(err));
        // The file is gone: re-read the snapshot so every open surface (dialog,
        // Settings, chip) drops the stale package together, not just this one.
        if (gone) void refreshUpdateStatus();
      } finally {
        setOpening(null);
      }
    },
  };
}

/** Which model action's request is running (drives busy labels), or null. */
export function pendingAction(a: UpdateActions, model: ActionModel): ActionId | null {
  if (a.cancelling) return "cancel";
  if (a.opening) return a.opening === "install" ? "install_pkg" : "reveal";
  if (a.busyKind === "install") return model.primary?.id ?? null;
  return a.busyKind === "skip" ? "skip" : null;
}

export type UpdateActions = ReturnType<typeof useUpdateActions>;
