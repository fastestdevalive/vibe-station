import type { DownloadKind, InstallResult, UpdateTarget } from "@/api/types";
import { visibleManual } from "./updateView";

/**
 * Manual-step / updated-copies block of the Update Dialog: generic steps,
 * Updated / Not updated lists, and sudo commands for copies that could not be
 * updated automatically. A saved dmg/deb is shown by `DownloadedFileBlock`;
 * the daemon's `compat` steps for it are filtered out here (`visibleManual`), and so are the
 * targets of the downloaded package's kind (`downloadedKind`) from "Not updated".
 */
export function ManualStepsBlock({
  result,
  targets,
  downloadedKind,
  onCopyCommand,
  copiedCommand,
}: {
  result: InstallResult;
  targets: UpdateTarget[];
  /** Kind of `status.downloaded`: its targets are explained by `DownloadedFileBlock`. */
  downloadedKind?: DownloadKind;
  onCopyCommand: (cmd: string) => void;
  copiedCommand: boolean;
}) {
  const manual = visibleManual(result);
  // With a saved package, a step that just says "update <package target> manually"
  // repeats the package's own instructions: drop it.
  const packagePaths = targets.filter((t) => downloadedKind && t.method === downloadedKind).map((t) => t.path);
  const listSteps = manual.filter(
    (s) => s.kind !== "command" && !packagePaths.some((p) => s.text.includes(p)),
  );
  const commandSteps = manual.filter((s) => s.kind === "command");

  const updatedCopies = result.updated ?? [];
  const updatedSet = new Set(updatedCopies);
  // A target already named by a step above is not listed a second time.
  const notUpdatedTargets = targets.filter(
    (t) =>
      !updatedSet.has(t.path) &&
      t.method !== downloadedKind &&
      !listSteps.some((s) => s.text.includes(t.path)),
  );

  // Nothing left to show: no empty container taking a layout gap.
  if (!listSteps.length && !updatedCopies.length && !notUpdatedTargets.length && !commandSteps.length) return null;

  return (
    <div className="update-dialog__manual-steps">
      {listSteps.length > 0 ? (
        <div className="update-dialog__steps">
          <ul className="update-dialog__step-list">
            {listSteps.map((step, idx) => (
              <li key={idx}>
                {step.url ? (
                  <a href={step.url} target="_blank" rel="noopener noreferrer" className="update-dialog__link">
                    {step.text}
                  </a>
                ) : (
                  step.text
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {updatedCopies.length > 0 ? (
        <div className="update-dialog__result-list">
          <span className="update-dialog__result-title">Updated:</span>
          <ul>
            {updatedCopies.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {notUpdatedTargets.length > 0 ? (
        <div className="update-dialog__result-list">
          <span className="update-dialog__result-title">Not updated (manual update required):</span>
          <ul>
            {notUpdatedTargets.map((t) => (
              <li key={`${t.method}:${t.path}`}>
                {t.path} ({t.method})
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {commandSteps.map((step, idx) => (
        <div key={`cmd-${idx}`} className="update-dialog__steps">
          <p className="update-dialog__step-text">Run this to update them:</p>
          <div className="update-dialog__cmd-box">
            <code className="update-dialog__cmd-text">{step.text}</code>
            <button
              type="button"
              className="btn btn--secondary btn--sm update-dialog__copy-btn"
              aria-label="Copy command"
              onClick={() => onCopyCommand(step.text)}
            >
              <span>{copiedCommand ? "Copied" : "Copy"}</span>
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
