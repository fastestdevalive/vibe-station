import { ActionButtons, ActionLinks } from "./ActionButtons";
import { DownloadedFileBlock } from "./DownloadedFileBlock";
import { ManualStepsBlock } from "./ManualStepsBlock";
import { recoveryFor } from "./errorRecovery";
import type { DialogCtx, DialogView } from "./dialogContext";

/**
 * The install could not finish on its own: the package the daemon saved on the
 * host (Install / Later; Show in Finder and Skip as links, offered only to a
 * viewer on the host), and any manual steps for other copies.
 */
export function manualUpdateView({
  status,
  model,
  handlers,
  pending,
  canOpen,
  opened,
  openFailed,
  copiedCommand,
  onCopyCommand,
}: DialogCtx): DialogView {
  const d = status.downloaded;
  return {
    body: (
      <div className="update-dialog__body">
        {d ? (
          <DownloadedFileBlock
            downloaded={d}
            onHost={canOpen}
            stale={openFailed}
            copiedCommand={copiedCommand}
            onCopyCommand={onCopyCommand}
          />
        ) : null}
        {status.lastResult ? (
          <ManualStepsBlock
            result={status.lastResult}
            targets={status.targets}
            downloadedKind={d?.kind}
            onCopyCommand={onCopyCommand}
            copiedCommand={copiedCommand}
          />
        ) : null}
        {opened ? (
          <div className="update-dialog__notice" role="status">
            {opened === "install" ? "Opened on the host computer — finish installing there." : "Shown on the host computer."}
          </div>
        ) : null}
        {status.lastError?.kind === "install" ? (
          <div className="update-dialog__notice">
            Last attempt failed: {recoveryFor(status.lastError).message}
          </div>
        ) : null}
        <ActionLinks model={model} handlers={handlers} pending={pending} />
      </div>
    ),
    footer: (
      <div className="update-dialog__footer">
        <ActionButtons model={model} handlers={handlers} pending={pending} releaseUrl={status.releaseUrl} />
      </div>
    ),
  };
}
