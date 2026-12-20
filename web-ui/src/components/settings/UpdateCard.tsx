import type { UpdateStatus } from "@/api/types";
import { ActionButtons, ActionLinks, type ActionHandlers } from "@/components/update/ActionButtons";
import { WhatsNew } from "@/components/update/ChangelogView";
import { installLabel, installPct } from "@/components/update/installProgress";
import { pendingAction, type UpdateActions } from "@/components/update/useUpdateActions";
import { updateActions, type ActionCaps } from "@/components/update/updateActions";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import { formatVersion, isLatestSkipped, restartPendingIsLatest, visibleManual } from "@/components/update/updateView";

/**
 * Settings > Updates: the calm inline card for the offered version. It renders
 * the same `updateActions` model as the dialog, so the state and the primary
 * action match. Restart-pending, rollback and install-error states keep their
 * own banners (see `UpdateSettingParts`), so the card is absent for them.
 */
export function UpdateCard({
  status: snapshot,
  caps,
  actions,
}: {
  status: UpdateStatus;
  caps: ActionCaps;
  actions: UpdateActions;
}) {
  // A restart pending for an OLDER version has its own banner; the card is about the newer offer.
  const status =
    snapshot.restartPending && !restartPendingIsLatest(snapshot)
      ? { ...snapshot, restartPending: undefined }
      : snapshot;
  const model = updateActions(status, caps, { openFailed: actions.openFailed, opened: actions.opened });
  if (model.state === "restart_pending" || model.state === "error") return null;

  const latest = status.latest ?? "";
  const version = formatVersion(latest);
  const d = status.downloaded;
  const pending = pendingAction(actions, model);
  const handlers: ActionHandlers = {
    update: () => actions.install(),
    download_host: () => actions.install(),
    download_again: () => actions.install(true),
    install_pkg: () => void actions.open("install"),
    reveal: () => void actions.open("reveal"),
    cancel: () => void actions.cancel(),
    // Same "Skipped vX · Undo" toast as the dialog's Skip.
    skip: () => actions.skip(latest, () => useUpdateStore.getState().setUndoSkipVersion(latest)),
    unskip: () => actions.unskip(latest),
  };

  let title = `${version} is available`;
  // The dialog's own title (Download needed / Manual update required); only "ready" gets the version.
  if (model.state === "manual") title = model.title === "Ready to install" ? `${version} ready to install` : model.title;
  else if (model.state === "installing") title = installLabel(status.install!);
  else if (model.state === "no_asset") title = `No prebuilt ${version} for ${status.platform}`;
  else if (model.state === "done") title = `${version} installed`;
  else if (isLatestSkipped(status)) title = `${version} skipped`;

  return (
    <div className="update-setting__card">
      <div className="update-setting__card-title">{title}</div>
      {model.subtitle ? <div className="update-setting__muted">{model.subtitle}</div> : null}

      {model.state === "installing" ? (
        <div
          className="update-dialog__progress-bar"
          role="progressbar"
          aria-label="Update progress"
          aria-valuenow={installPct(status.install!)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="update-dialog__progress-fill"
            style={{ width: `${Math.min(100, Math.max(0, installPct(status.install!)))}%` }}
          />
        </div>
      ) : null}

      {model.state === "manual" && d ? (
        <>
          <div className="update-setting__card-path">{d.path}</div>
          {!caps.canOpen ? (
            <div className="update-setting__muted">Open it on the host computer to finish.</div>
          ) : null}
          {actions.opened === "install" ? (
            <div className="update-setting__muted" role="status">
              Opened on the host computer — finish the steps there.
            </div>
          ) : null}
          {model.links.some((l) => l.id === "unskip") ? <div className="update-setting__muted">Skipped</div> : null}
          {status.lastError?.kind === "install" ? (
            <div className="update-setting__muted">
              {caps.canOpen ? "Last attempt failed — Install still works." : "Last attempt failed."}
            </div>
          ) : null}
        </>
      ) : null}

      {model.state === "manual" && !d && status.lastResult ? (
        <ul className="update-setting__steps">
          {visibleManual(status.lastResult).map((s, i) => (
            <li key={i}>{s.kind === "command" ? <code>{s.text}</code> : s.text}</li>
          ))}
        </ul>
      ) : null}

      {model.state === "available" ? (
        <WhatsNew
          changelog={status.changelog}
          behindCount={status.behindCount}
          currentVersion={status.current}
          latestVersion={status.latest}
          releaseUrl={status.releaseUrl}
        />
      ) : null}

      <div className="update-setting__card-actions">
        <ActionButtons
          model={{ primary: model.primary, secondary: model.secondary, links: [] }}
          handlers={handlers}
          pending={pending}
          releaseUrl={status.releaseUrl}
        />
        <ActionLinks model={model} handlers={handlers} pending={pending} />
      </div>
    </div>
  );
}
