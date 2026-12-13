import { DownloadedFileBlock } from "./DownloadedFileBlock";
import { ManualStepsBlock } from "./ManualStepsBlock";
import type { DialogCtx, DialogView } from "./dialogContext";
import { isKnownDownloadKind } from "./updateView";

/**
 * The install could not finish on its own: the package the daemon saved on the
 * host (Install / Show in Finder, offered only to a viewer on the host), and
 * any manual steps for other copies.
 */
export function manualUpdateView({
  status,
  canInstall,
  canDownload,
  canOpen,
  busy,
  opening,
  opened,
  openFailed,
  copiedCommand,
  onSkip,
  onClose,
  onCopyCommand,
  onUpdateNow,
  onOpenDownloaded,
}: DialogCtx): DialogView {
  const d = status.downloaded;
  // `openFailed` is only reachable with `canOpen` (its buttons render only then),
  // so the off-host copy needs no stale variant.
  const outcome = openFailed ? "saved file can't be opened" : "downloaded and verified ✓";
  const sub =
    d?.kind === "dmg"
      ? `macOS app — ${outcome}`
      : d?.kind === "deb"
        ? `.deb package — ${outcome}`
        : "Manual update required";

  return {
    body: (
      <div className="update-dialog__body">
        <p className="update-dialog__sub">{sub}</p>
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
            {opened === "install" ? "Opened on the host computer — finish the steps above." : "Shown on the host computer."}
          </div>
        ) : null}
      </div>
    ),
    footer: (
      <div className="update-dialog__footer">
        {canInstall && (
          <button type="button" className="btn btn--ghost" disabled={busy} onClick={onSkip}>
            Skip this version
          </button>
        )}
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          Close
        </button>
        {d && canDownload && (
          <button
            type="button"
            className={openFailed ? "btn btn--primary" : "btn btn--ghost"}
            disabled={busy}
            onClick={onUpdateNow}
          >
            Download again
          </button>
        )}
        {d && canOpen && !openFailed && isKnownDownloadKind(d.kind) && (
          <>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={opening !== null}
              onClick={() => onOpenDownloaded("reveal")}
            >
              {d.kind === "dmg" ? "Show in Finder" : "Show in folder"}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={opening !== null}
              onClick={() => onOpenDownloaded("install")}
            >
              {opening === "install" ? "Opening…" : "Install"}
            </button>
          </>
        )}
      </div>
    ),
  };
}
