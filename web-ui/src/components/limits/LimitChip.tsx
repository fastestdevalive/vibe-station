import type { Ref } from "react";
import type { AccountSummary, LimitWindow } from "@/api/types";
import { ModeIcon } from "@/components/agent/ModeIcon";
import { AccountChip } from "@/components/accounts/AccountChip";
import {
  ariaLabel,
  capitalize,
  cadenceBadge,
  cadenceFromWindowId,
  chipView,
  compactResetCountdown,
  resetCountdown,
  windowLabel,
  dollarsText,
} from "./limitsModel";

interface LimitChipProps {
  harness: string;
  window: LimitWindow | undefined;
  nowMs: number;
  /** "Slot 1" for aria. */
  slotLabel?: string;
  /** The account whose mark follows the percentage. Callers pass it ONLY for a
   *  harness with several accounts (plan B3.9). */
  account?: AccountSummary;
  expanded?: boolean;
  onClick?: () => void;
  /** Optional ref to the rendered button — lets the bar return
   *  focus to the tapped chip after the popup closes. */
  buttonRef?: Ref<HTMLButtonElement>;
  /** The slot's window id, used to show a cadence while the window has no data yet. */
  fallbackWindowId?: string;
}

/** Tooltip for the bar chip: reset time, plus an as-of note when dimmed, plus
 *  a reason when the window has one. The window label (agy) is prefixed. */
function tooltipText(
  harness: string,
  windowId: string | undefined,
  window: LimitWindow | undefined,
  view: ReturnType<typeof chipView>,
  nowMs: number,
): string {
  const parts: string[] = [];
  const label = windowLabel(harness, windowId ?? "", window?.label);
  if (label) parts.push(label);
  const money = dollarsText(window?.dollars);
  if (money) parts.push(money);
  if (window?.resetsAt) {
    parts.push(view.kind === "reset" ? "Reset" : capitalize(resetCountdown(window.resetsAt, nowMs)));
  }
  if (view.dim && view.asOfLabel) parts.push(`as of ${view.asOfLabel}`);
  if (view.reason) parts.push(view.reason);
  return parts.join(" · ");
}

/** The tappable limit chip in the status bar: cadence tag, a thin linear meter,
 *  the percentage and the time left until the window resets. */
export function LimitChip({
  harness,
  window,
  nowMs,
  slotLabel,
  account,
  expanded,
  onClick,
  buttonRef,
  fallbackWindowId,
}: LimitChipProps) {
  const view = chipView(window, nowMs);
  const cadence = window?.cadenceMinutes ?? cadenceFromWindowId(fallbackWindowId);
  const fillPct = view.pct !== null ? Math.min(view.pct, 100) : 0;

  const className = [
    "limit-chip",
    view.dim ? "limit-chip--dim" : "",
    view.kind === "warn" ? "limit-chip--warn" : "",
    view.kind === "limit" ? "limit-chip--limit" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const pctText = view.kind === "nodata" ? "—" : view.pctText;
  const accountName = account?.displayName;
  const label = ariaLabel(harness, window, view, nowMs);
  const fullLabel = accountName ? `${label}, ${accountName}` : label;
  const tooltipWindowId = window?.windowId ?? fallbackWindowId;
  const cadenceText = cadenceBadge(cadence);

  // Always show the time left once there is a future reset.
  const countdownText = compactResetCountdown(window?.resetsAt ?? null, nowMs);
  const showCountdown = countdownText !== "" && countdownText !== "reset";

  const title = [accountName, tooltipText(harness, tooltipWindowId, window, view, nowMs)]
    .filter(Boolean)
    .join(" · ");

  return (
    <button
      type="button"
      ref={buttonRef}
      className={className}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-label={slotLabel ? `${slotLabel}, ${fullLabel}` : fullLabel}
      title={title}
      onClick={onClick}
    >
      <ModeIcon iconKey={harness} channel="json" size={12} />
      {cadenceText ? <span className="limit-chip__cadence">{cadenceText}</span> : null}
      <span className="limit-chip__meter" aria-hidden="true">
        <span className="limit-chip__meter-fill" style={{ width: `${fillPct}%` }} />
      </span>
      <span className="limit-chip__pct">{pctText}</span>
      {account ? <AccountChip variant="mark" account={account} /> : null}
      {showCountdown ? <span className="limit-chip__countdown">{countdownText}</span> : null}
      {view.glyph ? <span className="limit-chip__glyph" aria-hidden="true">{view.glyph}</span> : null}
    </button>
  );
}
