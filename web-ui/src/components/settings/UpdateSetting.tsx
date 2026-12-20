import { useEffect, useState } from "react";
import { fetchUpdateStatus, setAutoCheck } from "@/api/update";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import { SectionHeader } from "./SectionHeader";
import { METHOD_LABEL } from "@/components/update/methodLabel";
import { useUpdateActions } from "@/components/update/useUpdateActions";
import { actionErrorCopy } from "@/components/update/errorRecovery";
import { dialogState, formatVersion, isSemver, restartPendingIsLatest, rolledBackRetry } from "@/components/update/updateView";
import {
  CheckError,
  InstallErrorBox,
  RestartPendingBanner,
  RolledBackBanner,
  Row,
} from "./UpdateSettingParts";
import { UpdateCard } from "./UpdateCard";
import { refreshUpdateStatus } from "@/components/update/refreshStatus";
import "@/styles/update.css";
import { forceFloor } from "./forceFloor";

/** Mirrors `FORCE_FLOOR` in rust/vst-daemon/src/update/service/mod.rs (a Rust test keeps them equal): a forced check inside this window returns the cached snapshot. */
const FORCE_FLOOR_MS = 30_000;

/** Settings > Updates: version info, check, install/skip actions, changelog, errors and recovery. */
export function UpdateSetting() {
  const status = useUpdateStore((s) => s.status);
  const canInstall = useUpdateStore((s) => s.canInstall);
  const canDownload = useUpdateStore((s) => s.canDownload);
  const canOpen = useUpdateStore((s) => s.canOpen);
  const actions = useUpdateActions();
  const [checking, setChecking] = useState(false);
  const [justChecked, setJustChecked] = useState(false);
  const [floorWaitS, setFloorWaitS] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);

  // Opening Settings re-reads the snapshot (a deleted saved package drops out; no GitHub call).
  useEffect(() => {
    void refreshUpdateStatus();
  }, []);

  // "checked just now" is only true for a minute.
  useEffect(() => {
    if (!justChecked) return;
    const id = setTimeout(() => setJustChecked(false), 60_000);
    return () => clearTimeout(id);
  }, [justChecked]);

  // The "try again in N s" hint clears itself once the floor has passed.
  useEffect(() => {
    if (floorWaitS <= 0) return;
    const id = setTimeout(() => setFloorWaitS(0), floorWaitS * 1000);
    return () => clearTimeout(id);
  }, [floorWaitS]);

  async function check() {
    const sinceForced = Date.now() - forceFloor.lastForcedAt;
    if (sinceForced < FORCE_FLOOR_MS) {
      // Inside the daemon's floor a forced check is a no-op; say so.
      setFloorWaitS(Math.ceil((FORCE_FLOOR_MS - sinceForced) / 1000));
      return;
    }
    forceFloor.lastForcedAt = Date.now();
    setChecking(true);
    try {
      const resp = await fetchUpdateStatus(true);
      useUpdateStore.getState().setFromCheck(resp);
      setJustChecked(true);
    } catch {
      /* keep the last known snapshot */
    } finally {
      setChecking(false);
    }
  }

  async function toggleAuto(on: boolean) {
    setActionError(null);
    try {
      useUpdateStore.getState().setStatus(await setAutoCheck(on));
    } catch (err) {
      setActionError(actionErrorCopy(err));
    }
  }

  const actionBusy = actions.busy;
  const handleInstall = () => actions.install();
  const handleSkip = (version: string) => actions.skip(version);

  if (!status) {
    return (
      <div>
        <SectionHeader title="Updates" />
        <div className="update-setting__muted">Loading…</div>
      </div>
    );
  }

  const devBuild = !isSemver(status.current);
  const fromSource = status.installMethod === "unknown";
  const latest = status.latest ?? "";
  const upToDate = !status.updateAvailable && !status.lastError && !rolledBackRetry(status);

  return (
    <div className="update-setting">
      <SectionHeader title="Updates" description="Check for new versions of Vibe Station." />

      <Row label="Current version">{formatVersion(status.current)}</Row>
      <Row label="Installed via">{METHOD_LABEL[status.installMethod]}</Row>
      {status.targets.length > 0 && (
        <Row label="Targets">
          <ul className="update-setting__targets">
            {status.targets.map((t) => (
              <li key={`${t.method}:${t.path}`}>
                {t.path}
                {t.version ? ` (${formatVersion(t.version)})` : ""}
                {t.auto ? "" : " — manual"}
              </li>
            ))}
          </ul>
        </Row>
      )}
      <Row label="Last checked">{status.checkedAt ? new Date(status.checkedAt).toLocaleString() : "Never"}</Row>

      {devBuild && (
        <div className="update-setting__muted update-setting__note">Development build — updates unavailable</div>
      )}
      {!devBuild && fromSource && (
        <div className="update-setting__muted update-setting__note">
          Installed from source — update manually
          {status.releaseUrl && (
            <>
              {" "}·{" "}
              <a href={status.releaseUrl} target="_blank" rel="noopener noreferrer" className="update-setting__link">
                View release ↗
              </a>
            </>
          )}
        </div>
      )}

      {/* Check button and Up to date badge */}
      {!devBuild && (
        <div className="update-setting__check-row">
          <button type="button" className="btn btn--ghost" disabled={checking} onClick={() => void check()}>
            {checking ? "Checking…" : "Check for updates"}
          </button>
          {floorWaitS > 0 && (
            <span role="status" className="update-setting__muted">
              Checked a few seconds ago — try again in {floorWaitS} s.
            </span>
          )}
          {justChecked && upToDate && floorWaitS === 0 && (
            <span className="update-setting__ok">You're up to date — checked just now</span>
          )}
        </div>
      )}

      {status.restartPending && <RestartPendingBanner status={status} canInstall={canInstall} />}

      {status.rolledBack && (
        <RolledBackBanner
          status={status}
          canInstall={canInstall}
          busy={actionBusy}
          onInstall={handleInstall}
          onSkip={handleSkip}
        />
      )}

      {/* The offered version: same state machine and primary action as the dialog. */}
      {!devBuild && ((status.updateAvailable && latest && !restartPendingIsLatest(status)) || status.install) && (
        <div className="update-setting__block">
          <UpdateCard status={status} caps={{ canInstall, canDownload, canOpen }} actions={actions} />
        </div>
      )}

      {!devBuild && <CheckError status={status} busy={checking} onRetry={() => void check()} />}

      {!devBuild && status.lastError?.kind === "install" && dialogState(status) === "error" && (
        <InstallErrorBox status={status} canInstall={canInstall} busy={actionBusy} onInstall={handleInstall} />
      )}

      {/* An open failure is already told by the card ("Download needed"). */}
      {(actionError ?? (actions.openFailed ? null : actions.actionError)) && (
        <div role="alert" className="update-setting__alert">
          {actionError ?? actions.actionError}
        </div>
      )}

      <label className="update-setting__auto">
        <input
          type="checkbox"
          checked={status.autoCheck}
          disabled={!canInstall}
          onChange={(e) => void toggleAuto(e.target.checked)}
        />
        Check for updates automatically
      </label>
      {!status.autoCheck && !status.checkedAt && (
        <div className="update-setting__muted update-setting__banner-note">Automatic checks are off · Never checked</div>
      )}
    </div>
  );
}
