import { InstallRecoveryActions, recoveryFor } from "./errorRecovery";
import { InstallProgressBody } from "./UpdateDialogParts";
import { InstalledDoneBody } from "./UpdateDoneState";
import { WhatsNew } from "./ChangelogView";
import { ActionButtons, ActionLinks } from "./ActionButtons";
import { UpdateNotice } from "./UpdateNotice";
import { formatVersion } from "./updateView";
import type { DialogCtx, DialogView } from "./dialogContext";

function Changelog({ status }: Pick<DialogCtx, "status">) {
  return (
    <WhatsNew
      changelog={status.changelog}
      behindCount={status.behindCount}
      currentVersion={status.current}
      latestVersion={status.latest}
      releaseUrl={status.releaseUrl}
    />
  );
}

/** The model's one-or-two buttons as the dialog footer. */
function ModelFooter({ status, model, handlers, pending }: Pick<DialogCtx, "status" | "model" | "handlers" | "pending">) {
  return (
    <div className="update-dialog__footer">
      <ActionButtons model={model} handlers={handlers} pending={pending} releaseUrl={status.releaseUrl} />
    </div>
  );
}

/** No prebuilt asset for this platform: point at the release page. */
export function noAssetView(ctx: DialogCtx): DialogView {
  const { status } = ctx;
  return {
    body: (
      <div className="update-dialog__body">
        <p className="update-dialog__sub">
          No prebuilt {formatVersion(status.latest ?? "")} for {status.platform}.
        </p>
        <Changelog status={status} />
      </div>
    ),
    footer: <ModelFooter {...ctx} />,
  };
}

/** An install is running: preflight, downloading, verifying or installing. */
export function installingView(ctx: DialogCtx): DialogView {
  const { stage, pct, startedBy } = ctx.status.install!;
  return {
    body: <InstallProgressBody stage={stage} pct={pct} startedBy={startedBy} />,
    footer: <ModelFooter {...ctx} />,
  };
}

/** Only non-running copies were updated, so there is nothing left to do. */
export function installedDoneView(ctx: DialogCtx): DialogView {
  const { status, copiedCommand, onCopyCommand } = ctx;
  return {
    body: <InstalledDoneBody status={status} copiedCommand={copiedCommand} onCopyCommand={onCopyCommand} />,
    footer: <ModelFooter {...ctx} />,
  };
}

/** The install failed: per-reason message; Retry + Close, "View release" as a link. */
export function installErrorView({ status, canInstall, busy, onUpdateNow, onClose }: DialogCtx): DialogView {
  const installError = status.lastError!;
  const recovery = recoveryFor(installError);
  const showRelease = recovery.actions.includes("view_release") && status.releaseUrl;
  return {
    body: (
      <div className="update-dialog__body">
        <UpdateNotice>
          <p>{recovery.message}</p>
          {recovery.detail ? <span className="update-dialog__muted">({recovery.detail})</span> : null}
        </UpdateNotice>
        {showRelease ? (
          <div className="update-dialog__links">
            <a className="update-dialog__link" href={status.releaseUrl} target="_blank" rel="noopener noreferrer">
              View release
            </a>
          </div>
        ) : null}
      </div>
    ),
    footer: (
      <div className="update-dialog__footer">
        <InstallRecoveryActions
          status={status}
          error={installError}
          canInstall={canInstall}
          busy={busy}
          onRetry={onUpdateNow}
          hideRelease
          extra={
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Close
            </button>
          }
        />
      </div>
    ),
  };
}

/** An update is on offer: targets, changelog; Update now + Later, Skip as a link. */
export function availableView(ctx: DialogCtx): DialogView {
  const { status, canInstall, canDownload, cancelledElsewhere, model, handlers, pending } = ctx;
  const autoTargets = status.targets.filter((t) => t.auto);
  const manualTargets = status.targets.filter((t) => !t.auto);
  const allManual = status.targets.length > 0 && autoTargets.length === 0;
  return {
    body: (
      <div className="update-dialog__body">
        {canInstall ? null : canDownload ? (
          <div className="update-dialog__readonly-notice">Downloads to the host computer's Downloads folder</div>
        ) : (
          <div className="update-dialog__readonly-notice">Update available — install from your computer</div>
        )}

        {cancelledElsewhere ? (
          <div className="update-dialog__notice" role="status">
            Cancelled from another client
          </div>
        ) : null}

        {allManual ? (
          <p className="update-dialog__sub">You'll get a package to install.</p>
        ) : status.targets.length > 0 ? (
          <div className="update-dialog__targets">
            <span className="update-dialog__targets-header">Will update:</span>
            <ul>
              {autoTargets.map((t) => (
                <li key={`${t.method}:${t.path}`}>
                  {t.path} ({t.method})
                </li>
              ))}
              {manualTargets.map((t) => (
                <li key={`${t.method}:${t.path}`}>
                  {t.path} ({t.method}) — update manually
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <Changelog status={status} />
        <ActionLinks model={model} handlers={handlers} pending={pending} />
      </div>
    ),
    footer: <ModelFooter {...ctx} />,
  };
}
