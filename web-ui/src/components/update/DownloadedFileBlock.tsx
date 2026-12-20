import type { DownloadedFile } from "@/api/types";
import { DEB_RELAUNCH_TEXT, isKnownDownloadKind } from "./updateView";

/** Single-quote `p` for a POSIX shell (`'` → `'\''`). */
export function shellQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

/** The last two mirror `DMG_STEPS` in `rust/vst-cli/src/commands/update_install.rs`; keep the wording in step. */
const DMG_STEPS = [
  "Install opens the disk image.",
  "Quit vibe-station (Cmd+Q), then drag vibe-station to Applications (Replace).",
  "Relaunch vibe-station (if macOS blocks it: System Settings → Privacy & Security → Open Anyway).",
];

const DEB_STEPS = ["Install opens it in this computer's software installer, if it has one.", DEB_RELAUNCH_TEXT];

/** First step for a viewer not on the host (no Install button there). */
const DMG_OFF_HOST_FIRST_STEP = "On the host computer, open the disk image.";
const DEB_OFF_HOST_FIRST_STEP = "On the host computer, open it in the software installer or run the command above.";

/**
 * The package the daemon saved on the host (`UpdateStatus.downloaded`): where it
 * is, how to finish, and for a `.deb` the copyable `apt install` command.
 * `onHost` false = a phone or remote browser viewing the host's download (no
 * Install / Show there, so the first step tells them to act on the host).
 */
export function DownloadedFileBlock({
  downloaded,
  onHost,
  stale,
  copiedCommand,
  onCopyCommand,
}: {
  downloaded: DownloadedFile;
  onHost: boolean;
  /**
   * The recorded file was reported changed/missing: show where it was, no
   * command, no steps. A kind this build does not know gets the same
   * path-only view.
   */
  stale?: boolean;
  copiedCommand: boolean;
  onCopyCommand: (cmd: string) => void;
}) {
  if (stale || !isKnownDownloadKind(downloaded.kind)) {
    return (
      <div className="update-dialog__deb-info">
        <p className="update-dialog__deb-path">
          {stale ? "Was saved to" : "Saved to"} <code>{downloaded.path}</code>
        </p>
      </div>
    );
  }
  const cmd = downloaded.kind === "deb" ? `sudo apt install ${shellQuote(downloaded.path)}` : null;
  const onHostSteps = downloaded.kind === "dmg" ? DMG_STEPS : DEB_STEPS;
  const offHostFirst = downloaded.kind === "dmg" ? DMG_OFF_HOST_FIRST_STEP : DEB_OFF_HOST_FIRST_STEP;
  const steps = onHost ? onHostSteps : [offHostFirst, ...onHostSteps.slice(1)];
  return (
    <div className="update-dialog__deb-info">
      <p className="update-dialog__deb-path">
        {onHost ? (
          <>
            Saved to <code>{downloaded.path}</code>
          </>
        ) : (
          <>
            Downloaded to <code>{downloaded.path}</code> on the host
          </>
        )}
      </p>
      {cmd ? (
        <div className="update-dialog__cmd-box">
          <code className="update-dialog__cmd-text">{cmd}</code>
          <button
            type="button"
            className="btn btn--secondary btn--sm update-dialog__copy-btn"
            aria-label="Copy command"
            onClick={() => onCopyCommand(cmd)}
          >
            <span>{copiedCommand ? "Copied" : "Copy"}</span>
          </button>
        </div>
      ) : null}
      <details className="update-details">
        <summary>How to finish ({steps.length} steps)</summary>
        <ul className="update-dialog__step-list">
          {steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}
