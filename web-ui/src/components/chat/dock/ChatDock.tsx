import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { ChatDockContext } from "./dockContext";
import type { DockRowId } from "./DockRow";
import "./dock.css";

const MESSAGES_MIN_PX = 56;

export interface ChatDockProps {
  children: ReactNode;
  /** Full-width strips that are not dock rows (schedule strip, task tray): rendered AFTER the cards. */
  after?: ReactNode;
  /** Return focus to the composer (called when Esc closes the open row). */
  focusComposer(): void;
}

/**
 * Stacks the dock cards above the composer; at most one card's list is open. The cards are ALWAYS separate
 * full-width cards (never merged into a summary bar) and nothing here reads keyboard / focus / IME state.
 */
export function ChatDock({ children, after, focusComposer }: ChatDockProps): JSX.Element {
  const [openId, setOpenId] = useState<DockRowId | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Cap the dock at 45% of the chat pane (never the viewport) and round down to whole cards (at least one),
  // so the composer is never pushed out of the pane. Reads pane / footer geometry only: no focus, keyboard or IME state.
  useEffect(() => {
    const root = rootRef.current;
    const pane = root?.closest<HTMLElement>(".chat-pane");
    const footer = root?.closest<HTMLElement>(".chat-pane__footer");
    if (!root || !pane || !footer || typeof ResizeObserver === "undefined") return;
    const rowsEl = root.querySelector<HTMLElement>(".chat-dock__rows");
    const apply = () => {
      const paneH = pane.clientHeight;
      if (paneH <= 0) return;
      const other = Math.max(0, footer.offsetHeight - root.offsetHeight);
      const raw = Math.max(0, Math.floor(Math.min(paneH * 0.45, paneH - MESSAGES_MIN_PX - other)));
      const gap = parseFloat(rowsEl ? getComputedStyle(rowsEl).rowGap : "") || 6;
      const rows = Array.from(root.querySelectorAll<HTMLElement>(".chat-dock__rows .chat-dock-row"));
      // A card's closed height: its bar (an open row's list is excluded).
      const heads = rows.map((r) => r.offsetHeight - (r.querySelector<HTMLElement>(":scope > .chat-dock-row__list")?.offsetHeight ?? 0));
      const afterEl = root.querySelector<HTMLElement>(".chat-dock__after");
      const afterH = afterEl ? afterEl.offsetHeight + gap : 0;
      const stack = heads.reduce((a, h) => a + h, 0) + Math.max(0, heads.length - 1) * gap + afterH;
      let limit = raw;
      let listMax = 280;
      if (heads.length > 0) {
        if (rows.some((r) => r.dataset.open === "true") || root.querySelector('.task-tray[data-mode="bar"]')) {
          // An open list gets what the limit leaves after every card's bar (the dock scrolls as one beyond that).
          listMax = Math.max(88, Math.min(280, raw - stack));
        } else if (stack > raw) {
          // Whole closed cards only (never a slice), but always at least the first one.
          let sum = 0;
          let fit = 0;
          for (const h of heads) {
            const next = sum + (fit > 0 ? gap : 0) + h;
            if (next > raw && fit > 0) break;
            sum = next;
            fit += 1;
          }
          limit = sum; // strips after the cards are reached by scrolling
        }
        limit = Math.max(limit, heads[0] ?? 0);
      }
      const set = (name: string, v: string) => {
        if (root.style.getPropertyValue(name) !== v) root.style.setProperty(name, v);
      };
      set("--dock-limit", `${limit}px`);
      set("--dock-list-max", `${listMax}px`);
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(pane);
    ro.observe(footer);
    // Opening/closing a row or the tray changes the dock's CONTENT (not its own scrolled box), so watch the content too.
    if (rowsEl) ro.observe(rowsEl);
    const afterBox = root.querySelector<HTMLElement>(".chat-dock__after");
    if (afterBox) ro.observe(afterBox);
    return () => ro.disconnect();
  }, []);

  const value = useMemo(
    () => ({ openId, setOpenId, focusComposer }),
    [openId, focusComposer],
  );
  return (
    <ChatDockContext.Provider value={value}>
      <div
        ref={rootRef}
        className="chat-dock"
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          if (openId !== null) {
            // First Esc: close the list and put focus back on its trigger (+N / the row button).
            e.stopPropagation();
            const row = rootRef.current?.querySelector<HTMLElement>(`[data-dock-row="${openId}"]`);
            const trigger =
              row?.querySelector<HTMLElement>(".chat-dock-row__plus, .chat-dock-row__button") ??
              row?.querySelector<HTMLElement>(".chat-dock-row__head button");
            setOpenId(null);
            if (trigger) trigger.focus();
            else focusComposer();
          } else if ((e.target as HTMLElement).closest(".chat-dock-row__head")) {
            // Further Esc, focus on a closed row's trigger: now to the composer.
            e.stopPropagation();
            focusComposer();
          }
        }}
      >
        <div className="chat-dock__rows">{children}</div>
        {after ? <div className="chat-dock__after">{after}</div> : null}
      </div>
    </ChatDockContext.Provider>
  );
}
