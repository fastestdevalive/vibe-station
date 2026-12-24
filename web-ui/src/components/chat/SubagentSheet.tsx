import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, Unlink } from "lucide-react";
import type { Session, SessionState } from "@/api/types";
import type { ApiInstance } from "@/api";
import { usePortalRoot } from "@/context/DemoEnv";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { sessionLabel } from "@/lib/sessionLabel";
import { useSessionStatus } from "@/lib/statusBadge";
import { statusWord } from "./SubagentItem";

export interface SubagentSheetProps {
  relation: "child" | "parent";
  target: Session;
  state: SessionState;
  /** The chip's box at the time it was asked for (anchors the small menu on a desktop). */
  rect: DOMRect;
  api?: ApiInstance | undefined;
  onOpen: (target: Session) => void;
  /** Detach (or leave the parent) was confirmed. */
  onDetach: () => void;
  /** Dismissed without a choice, or after one. */
  onClose: () => void;
}

/**
 * A chip's actions : long press on a phone, right click / the Menu key on a desktop.
 * Open and Detach, in a bottom sheet on touch / narrow screens and a small menu beside the chip
 * otherwise. Detach asks IN the sheet: the question replaces the rows, nothing else pops up.
 */
export function SubagentSheet({ relation, target, state, rect, api, onOpen, onDetach, onClose }: SubagentSheetProps) {
  const portalRoot = usePortalRoot();
  const sheet = useMediaQuery(`(pointer: coarse), ${MOBILE_QUERY}`);
  const [asking, setAsking] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const label = sessionLabel(target);
  const { status, pr } = useSessionStatus(target);
  const isParent = relation === "parent";

  // Focus the first action on open; Cancel when the question replaces the rows (the safe answer).
  useEffect(() => {
    const first = panelRef.current?.querySelector<HTMLElement>(asking ? "[data-cancel]" : "[role=menuitem]");
    first?.focus();
  }, [asking]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (asking || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    const items = Array.from(panelRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
    const at = items.indexOf(e.target as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  const place = sheet
    ? undefined
    : { position: "fixed" as const, left: Math.max(8, rect.left), top: rect.bottom + 4 };

  return createPortal(
    <div className="chat-subagent-sheet__backdrop" data-sheet={sheet ? "true" : "false"} onPointerDown={onClose}>
      <div
        ref={panelRef}
        className="chat-subagent-sheet"
        role={asking ? "alertdialog" : "menu"}
        aria-label={asking ? (isParent ? `Leave parent ${label}?` : `Detach ${label}?`) : label}
        style={place}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        {asking ? (
          <>
            <div className="chat-subagent-sheet__ask">{isParent ? `Leave parent ${label}?` : `Detach ${label}?`}</div>
            <div className="chat-subagent-sheet__note">
              {isParent ? "Both keep running. They are no longer linked." : "It keeps running. It is no longer listed here."}
            </div>
            <div className="chat-subagent-sheet__buttons">
              <button type="button" className="chat-subagent-sheet__btn chat-subagent-sheet__btn--danger" onClick={onDetach}>
                {isParent ? "Leave" : "Detach"}
              </button>
              <button type="button" data-cancel className="chat-subagent-sheet__btn" onClick={onClose}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="chat-subagent-sheet__head">
              <StatusBadge status={target.type === "agent" ? status : "none"} pr={pr} size={14} surface="menu">
                <SessionHarnessIcon session={target} size={14} />
              </StatusBadge>
              <b className="chat-subagent-sheet__name">{label}</b>
              {target.type === "agent" ? <span className="chat-subagent-sheet__status">{statusWord(state)}</span> : null}
            </div>
            <button
              type="button"
              role="menuitem"
              className="chat-subagent-sheet__row"
              onClick={() => {
                onClose();
                onOpen(target);
              }}
            >
              <ExternalLink size={14} aria-hidden="true" />
              Open
            </button>
            {api ? (
              <button type="button" role="menuitem" className="chat-subagent-sheet__row" onClick={() => setAsking(true)}>
                <Unlink size={14} aria-hidden="true" />
                {isParent ? "Leave parent" : "Detach"}
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>,
    portalRoot,
  );
}
