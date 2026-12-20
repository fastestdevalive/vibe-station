import { Logo } from "@/components/shared/Logo";
import type { UpdateStatus } from "@/api/types";
import { formatVersion } from "./updateView";

/** Logo, "Vibe Station vX" and one subtitle line: the top of every dialog state. */
export function UpdateHeader({ status, subtitle }: { status: UpdateStatus; subtitle: string }) {
  const version = status.restartPending?.version ?? status.latest;
  return (
    <div className="update-dialog__header">
      <span className="update-dialog__header-logo" aria-hidden="true">
        <Logo size={28} />
      </span>
      <div className="update-dialog__header-text">
        <div className="update-dialog__headline">
          Vibe Station{version ? ` ${formatVersion(version)}` : ""}
        </div>
        {subtitle ? <div className="update-dialog__subtitle">{subtitle}</div> : null}
      </div>
    </div>
  );
}
