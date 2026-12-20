import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog } from "@/components/dialogs/Dialog";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import { copyText } from "@/lib/copyText";
import { useDaemonRestart } from "./useDaemonRestart";
import { pendingAction, useUpdateActions } from "./useUpdateActions";
import { updateActions } from "./updateActions";
import type { ActionHandlers } from "./ActionButtons";
import type { DialogCtx, DialogView } from "./dialogContext";
import { UpdateHeader } from "./UpdateHeader";
import { UpdateNotice } from "./UpdateNotice";
import { refreshUpdateStatus } from "./refreshStatus";
import {
  availableView,
  installErrorView,
  installedDoneView,
  installingView,
  noAssetView,
} from "./UpdateDialogViews";
import { restartPendingView } from "./RestartPendingView";
import { manualUpdateView } from "./ManualUpdateView";

export function UpdateDialog() {
  const status = useUpdateStore((s) => s.status);
  const canInstall = useUpdateStore((s) => s.canInstall);
  const canDownload = useUpdateStore((s) => s.canDownload);
  const canOpen = useUpdateStore((s) => s.canOpen);
  const dialogOpen = useUpdateStore((s) => s.dialogOpen);
  const setDialogOpen = useUpdateStore((s) => s.setDialogOpen);
  const setRemindedFor = useUpdateStore((s) => s.setRemindedFor);

  const actions = useUpdateActions();
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [cancelledElsewhere, setCancelledElsewhere] = useState(false);
  const installSeen = useRef(false);
  const { cancelledHere, clearOpened } = actions;

  const handleClose = useCallback(() => setDialogOpen(false), [setDialogOpen]);
  const restart = useDaemonRestart({ enabled: dialogOpen, onAccepted: handleClose });

  const handleCopyCommand = async (cmd: string) => {
    if (await copyText(cmd)) {
      setCopiedCommand(true);
      setTimeout(() => setCopiedCommand(false), 2000);
    }
  };

  // An install that vanished with no result/error while this tab did not
  // cancel it was cancelled from another client.
  const hasInstall = Boolean(status?.install);
  const noOutcome = !status?.lastResult && !status?.lastError && !status?.restartPending && !status?.rolledBack;
  useEffect(() => {
    if (hasInstall) {
      installSeen.current = true;
      setCancelledElsewhere(false);
    } else if (installSeen.current) {
      installSeen.current = false;
      if (!cancelledHere.current && noOutcome) setCancelledElsewhere(true);
      cancelledHere.current = false;
    }
  }, [hasInstall, noOutcome, cancelledHere]);

  // Opening the dialog re-reads the snapshot: a saved package deleted meanwhile drops out.
  useEffect(() => {
    if (dialogOpen) void refreshUpdateStatus();
  }, [dialogOpen]);

  useEffect(() => {
    // Any close (Close, Skip, Later, outside) drops the "Opened…" notice.
    if (!dialogOpen) {
      setCancelledElsewhere(false);
      clearOpened();
    }
  }, [dialogOpen, clearOpened]);

  if (!dialogOpen || !status) return null;

  const latest = status.latest ?? "";
  const model = updateActions(
    status,
    { canInstall, canDownload, canOpen },
    { openFailed: actions.openFailed, opened: actions.opened },
  );
  const onUpdateNow = () => actions.install();
  const handlers: ActionHandlers = {
    update: onUpdateNow,
    download_host: onUpdateNow,
    retry: onUpdateNow,
    download_again: () => actions.install(true),
    install_pkg: () => void actions.open("install"),
    reveal: () => void actions.open("reveal"),
    cancel: () => void actions.cancel(),
    // "Later" on an offer hides the chip for this version; elsewhere it just closes.
    later: () => {
      if (model.state === "available" && latest) setRemindedFor(latest);
      handleClose();
    },
    close: handleClose,
    done: handleClose,
    skip: () => {
      if (!latest) return;
      actions.skip(latest, () => {
        useUpdateStore.getState().setUndoSkipVersion(latest);
        setDialogOpen(false);
      });
    },
    unskip: () => latest && actions.unskip(latest),
  };
  const pending = pendingAction(actions, model);

  const ctx: DialogCtx = {
    status,
    model,
    handlers,
    pending,
    canInstall,
    canDownload,
    canOpen,
    opening: actions.opening,
    opened: actions.opened,
    openFailed: actions.openFailed,
    busy: actions.busy,
    cancelling: actions.cancelling,
    copiedCommand,
    cancelledElsewhere,
    restart,
    onClose: handleClose,
    onUpdateNow,
    onCopyCommand: (cmd) => void handleCopyCommand(cmd),
  };

  const view: DialogView = (() => {
    switch (model.state) {
      case "no_asset":
        return noAssetView(ctx);
      case "installing":
        return installingView(ctx);
      case "restart_pending":
        return restartPendingView(ctx);
      case "manual":
        return manualUpdateView(ctx);
      case "done":
        return installedDoneView(ctx);
      case "error":
        return installErrorView(ctx);
      case "available":
        return availableView(ctx);
    }
  })();

  return (
    <Dialog
      open={dialogOpen}
      title={model.title}
      onClose={handleClose}
      footer={view.footer}
      cardClassName="update-dialog"
    >
      <UpdateHeader status={status} subtitle={model.subtitle} />
      {view.body}
      {actions.actionError ? <UpdateNotice>{actions.actionError}</UpdateNotice> : null}
    </Dialog>
  );
}
