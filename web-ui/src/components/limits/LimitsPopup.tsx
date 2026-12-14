import { useEffect, useRef } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import type { LimitSlotRef, LimitWindow, LimitsResult } from "@/api/types";
import { ACCOUNT_WORDS, accountOf } from "@/lib/accounts";
import { AccountChip } from "@/components/accounts/AccountChip";
import { useServerStore } from "@/hooks/useServerStore";
import { useRovingListNav } from "@/hooks/useRovingListNav";
import { ModeIcon } from "@/components/agent/ModeIcon";
import { formatTimeAgo } from "@/lib/timeAgo";
import {
  capitalize,
  chipView,
  formatLocalResetTime,
  groupByAccount,
  harnessLabel,
  resetCountdown,
  rowTitle,
  sameRef,
  slotKey,
  statusReason,
  dollarsText,
  type SlotIndex,
} from "./limitsModel";

interface LimitsPopupProps {
  slotIndex: SlotIndex;
  slots: [LimitSlotRef, LimitSlotRef];
  harnesses: LimitsResult[];
  host: string;
  nowMs: number;
  refreshing: boolean;
  cooldownUntil: number | null;
  error: string | null;
  onPick: (ref: LimitSlotRef) => void;
  onRefresh: () => void;
  onClose: () => void;
}

/** Human wait label for the refresh cooldown. */
function cooldownLabel(remainingMs: number): string {
  return `Wait ${Math.max(1, Math.ceil(remainingMs / 1000))}s`;
}

const CHECK_ICON = (
  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
    <path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** Smallest bar fill for a non-zero usage, so 0.3% still shows a sliver. */
const MIN_VISIBLE_FILL_PCT = 1.5;

/** One pickable window row (a full `LimitSlotRef`, account included):
 *  title left, percentage right, a linear bar under them, then a line with the
 *  reset countdown + local clock time and any dollar amount / slot tag. */
function PopupRow({
  harness,
  window,
  message,
  nowMs,
  checked,
  inOtherSlot,
  otherSlotNumber,
  tabbable,
  setRowRef,
  onFocusRow,
  onPick,
}: {
  harness: string;
  window: LimitWindow;
  message?: string | null;
  nowMs: number;
  checked: boolean;
  inOtherSlot: boolean;
  otherSlotNumber: number;
  tabbable: boolean;
  setRowRef: (el: HTMLDivElement | null) => void;
  onFocusRow: () => void;
  onPick: () => void;
}) {
  const view = chipView(window, nowMs);
  const title = rowTitle(harness, window.windowId, window.label, window.cadenceMinutes);
  const money = dollarsText(window.dollars);
  const exactTime = formatLocalResetTime(window.resetsAt, nowMs);
  const fill = view.pct === null
    ? 0
    : Math.max(Math.min(view.pct, 100), view.pct > 0 ? MIN_VISIBLE_FILL_PCT : 0);

  let resetText: string;
  if (view.kind === "nodata") {
    resetText = statusReason(window.status, message ?? null) ?? "No data yet";
  } else if (view.kind === "reset") {
    resetText = "Reset";
  } else {
    const countdown = window.resetsAt ? resetCountdown(window.resetsAt, nowMs) : null;
    resetText = view.kind === "limit"
      ? ["Limit reached", countdown].filter(Boolean).join(" · ")
      : countdown ? capitalize(countdown) : "";
  }

  const showAbs = view.kind !== "nodata" && view.kind !== "reset" && Boolean(exactTime);
  // A stale row is dimmed; when it was last read lives in its tooltip.
  const readAgo = formatTimeAgo(window.asOf, nowMs);
  const staleTitle = !view.dim
    ? undefined
    : readAgo === "now" || readAgo === ""
      ? "Last updated just now"
      : `Last updated ${readAgo} ago`;

  const className = [
    "limits-popup__row",
    `limits-popup__row--${view.kind}`,
    view.dim ? "limits-popup__row--dim" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={setRowRef}
      className={className}
      role="menuitemradio"
      aria-checked={checked}
      tabIndex={tabbable ? 0 : -1}
      onClick={onPick}
      onFocus={onFocusRow}
      title={staleTitle}
    >
      <span className="limits-popup__check">{checked ? CHECK_ICON : null}</span>
      <span className="limits-popup__name">
        {title}
        {staleTitle ? <span className="sr-only">{` (stale, ${staleTitle.toLowerCase()})`}</span> : null}
      </span>
      <span className="limits-popup__pct">
        {view.pctText}
        {view.glyph ? <b className="limits-popup__glyph" aria-hidden="true">{view.glyph}</b> : null}
      </span>
      <span
        className={view.pct === null ? "limits-popup__bar limits-popup__bar--none" : "limits-popup__bar"}
        aria-hidden="true"
      >
        {view.pct === null ? null : <i style={{ width: `${fill}%` }} />}
      </span>
      <span className="limits-popup__meta">
        <span className="limits-popup__reset">{resetText}</span>
        {showAbs || money || inOtherSlot ? (
          <span className="limits-popup__extra">
            {money ? <span>{money}</span> : null}
            {inOtherSlot ? <span className="limits-popup__slot">Slot {otherSlotNumber}</span> : null}
            {showAbs ? <span className="limits-popup__abs">{exactTime}</span> : null}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** Rows of one account group, headed "Claude · Work" when the harness has more
 *  than one account (plan B3.9); a single-account harness keeps its bare label. */
function AccountGroupRows({
  harness,
  accountId,
  results,
  multipleAccounts,
  slotIndex,
  slots,
  nowMs,
  rowRefs,
  nav,
  onPick,
}: {
  harness: string;
  accountId?: string;
  results: LimitsResult[];
  multipleAccounts: boolean;
  slotIndex: SlotIndex;
  slots: [LimitSlotRef, LimitSlotRef];
  nowMs: number;
  rowRefs: RefObject<Map<string, HTMLDivElement>>;
  nav: ReturnType<typeof useRovingListNav>;
  onPick: (ref: LimitSlotRef) => void;
}) {
  const accounts = useServerStore((s) => s.accounts);
  const other = slotIndex === 0 ? 1 : 0;
  const account = accountOf(accounts, harness, accountId);
  const heading = multipleAccounts ? (
    <>
      {harnessLabel(harness)} ·{" "}
      {account ? (
        <>
          <AccountChip variant="inline" account={account} />
          {account.id === "system" ? <span className="limits-popup__tag">{ACCOUNT_WORDS.system}</span> : null}
        </>
      ) : (
        accountId ? <AccountChip variant="inline" removed /> : ACCOUNT_WORDS.system
      )}
    </>
  ) : (
    harnessLabel(harness)
  );
  const empty = results.every((r) => r.windows.length === 0);
  return (
    <div>
      <div className="limits-popup__group-title">
        <ModeIcon iconKey={harness} channel="json" size={13} />
        <span className="limits-popup__group-label">{heading}</span>
      </div>
      {results.map((result) =>
        result.windows.map((w) => {
          const ref: LimitSlotRef = {
            harness,
            windowId: w.windowId,
            ...(accountId ? { accountId } : {}),
          };
          const path = slotKey(ref);
          return (
            <PopupRow
              key={path}
              harness={harness}
              window={w}
              message={result.message}
              nowMs={nowMs}
              checked={sameRef(slots[slotIndex], ref)}
              inOtherSlot={sameRef(slots[other], ref)}
              otherSlotNumber={other + 1}
              tabbable={nav.isTabbable(path)}
              setRowRef={(el) => {
                if (el) rowRefs.current.set(path, el);
                else rowRefs.current.delete(path);
              }}
              onFocusRow={() => nav.setCursorPath(path)}
              onPick={() => onPick(ref)}
            />
          );
        }),
      )}
      {/* No window row to carry it: the harness's own message says why. */}
      {empty && results[0] && results[0].status !== "ok" ? (
        <div className="limits-popup__reason">
          {results[0].message ?? statusReason(results[0].status, null)}
        </div>
      ) : null}
    </div>
  );
}

export function LimitsPopup({
  slotIndex,
  slots,
  harnesses,
  host,
  nowMs,
  refreshing,
  cooldownUntil,
  error,
  onPick,
  onRefresh,
  onClose,
}: LimitsPopupProps) {
  const groups = groupByAccount(harnesses);
  const n = slotIndex + 1;

  // One navigable row per (harness, account, window), keyed by the full slot.
  const refByPath = new Map<string, LimitSlotRef>();
  const rows = groups.flatMap((g) =>
    g.accounts.flatMap((a) =>
      a.results.flatMap((r) =>
        r.windows.map((w) => {
          const ref: LimitSlotRef = {
            harness: g.harness,
            windowId: w.windowId,
            ...(a.accountId ? { accountId: a.accountId } : {}),
          };
          const path = slotKey(ref);
          refByPath.set(path, ref);
          return { path };
        }),
      ),
    ),
  );

  const nav = useRovingListNav(rows, {
    onOpen: (path) => {
      const ref = refByPath.get(path);
      if (ref) onPick(ref);
    },
    initialCursor: slotKey(slots[slotIndex]),
  });

  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // A pinned limit may have vanished (no cursor) — fall back to the first row so the popup stays keyboard-reachable.
    const target = nav.cursorPath ?? rows[0]?.path;
    if (!target) {
      dialogRef.current?.focus();
      return;
    }
    rowRefs.current.get(target)?.focus();
  }, [nav.cursorPath]);

  // The newest read across every harness, shown relative ("Updated 5m ago").
  const newestAsOf = harnesses.reduce<number | null>((max, r) => {
    const t = new Date(r.asOf).getTime();
    return Number.isNaN(t) ? max : max === null ? t : Math.max(max, t);
  }, null);
  const ago = newestAsOf === null ? "" : formatTimeAgo(newestAsOf, nowMs);
  const updatedText = ago === "" ? "" : ago === "now" ? "Updated just now" : `Updated ${ago} ago`;

  const inCooldown = cooldownUntil != null && nowMs < cooldownUntil;
  const refreshDisabled = refreshing || inCooldown;
  const refreshLabel = refreshing ? "Refreshing…" : inCooldown ? cooldownLabel(cooldownUntil! - nowMs) : "Refresh ↻";

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    nav.handleKeyDown(e);
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="limits-popup"
      role="dialog"
      aria-label={`Replace slot ${n}`}
      onKeyDown={onKeyDown}
    >
      <div className="limits-popup__group-title">
        Replace slot {n} · {host}
      </div>
      {groups.map((g) => (
        <div key={g.harness}>
          {g.accounts.map((a) => (
            <AccountGroupRows
              key={a.accountId ?? "system"}
              harness={g.harness}
              {...(a.accountId ? { accountId: a.accountId } : {})}
              results={a.results}
              multipleAccounts={g.accounts.length > 1}
              slotIndex={slotIndex}
              slots={slots}
              nowMs={nowMs}
              rowRefs={rowRefs}
              nav={nav}
              onPick={onPick}
            />
          ))}
        </div>
      ))}
      {error ? <div className="limits-popup__reason">{error}</div> : null}
      <div className="limits-popup__footer">
        <span className="limits-popup__updated">{updatedText}</span>
        <button
          type="button"
          className="limit-chip"
          disabled={refreshDisabled}
          onClick={onRefresh}
        >
          {refreshLabel}
        </button>
      </div>
    </div>
  );
}
