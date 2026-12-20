import { useEffect, useRef, type ReactNode } from "react";
import { Unlink } from "lucide-react";
import type { Session, SessionState } from "@/api/types";
import type { ApiInstance } from "@/api";
import { StatusDot } from "@/components/layout/StatusDot";
import { SessionModeIcon } from "@/components/agent/SessionModeIcon";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";
import { isNeedsApproval, sessionStatus } from "@/lib/worktreeStatus";

/**
 * Wording for a SUBAGENT's state. `waiting_for_human` is the daemon's name for "blocked, needs a
 * reply" — but a session spawned by an agent is blocked on that agent, not on the person reading
 * this row. Only the wording changes; the colour/glyph stay (no `docs/STATUS-INDICATORS.md` change).
 */
export function statusPhrase(
  state: SessionState,
  pendingApprovals?: number,
  stateReason?: string | null,
): string {
  if (isNeedsApproval(state, pendingApprovals, stateReason)) {
    return "needs approval";
  }
  if (state === "waiting_for_human") return "waiting for agent";
  return state.replace(/_/g, " ");
}

/**
 * - `header`: the original inline pill (AgentPaneSlot).
 * - `row`: an open dock list row: dot, icon, name, status word, Detach in its kept place.
 * - `chip`: the SAME element in the dock's one-line preview: dot, icon, name only.
 * One component, so a chip and a list row cannot drift apart (board 2c).
 */
export type SubagentItemVariant = "header" | "row" | "chip";

export interface SubagentItemProps {
  relation: "child" | "parent";
  target: Session;
  /** The session whose subagent row this is (worktree boundary + parent-link wording). */
  self: Session;
  state: SessionState;
  variant: SubagentItemVariant;
  onOpen: (target: Session) => void;
  api?: ApiInstance | undefined;
  /** Ask to detach `target` (opens the confirm popup, owned by `SubagentRow`). Rows show a button; chips use the context menu. */
  onDetachRequest?: ((rect: DOMRect) => void) | undefined;
  /** Ask to open the chip's action menu (long press, right click, the Menu key). Chips only. */
  onMenuRequest?: ((rect: DOMRect) => void) | undefined;
  /** The confirm popup (chips / header pills), when it is open for this item. */
  confirmNode?: ReactNode;
  /** The question for a LIST ROW: it takes the place of the row's right end, in the row itself (board 2c). */
  confirmInline?: InlineConfirm | undefined;
  /** Chips: the key `useFitChips` measures. */
  chipKey?: string;
  /** Chips: measured but not shown (does not fit the line). */
  overflow?: boolean;
  /** Show the muted "Parent" word before the name (off for a parent-only line). */
  parentWord?: boolean;
}

/** What the in-row "Detach X?" asks, and what its two buttons do. */
export interface InlineConfirm {
  label: string;
  confirmText: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Hold this long (ms) on a touch chip to open its menu. */
export const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/**
 * Where `target` lives, for rows only: the branch after the name for another worktree, "Direct
 * agent, <project>" for a direct agent of another project. Same context: nothing.
 */
export function useLocationHint(target: Session, self: Session): string | null {
  const worktrees = useServerStore((s) => s.worktrees);
  const projects = useServerStore((s) => s.projects);
  if (target.worktreeId === self.worktreeId && target.projectId === self.projectId) return null;
  if (target.worktreeId) {
    const w = worktrees.find((x) => x.id === target.worktreeId);
    return w ? w.branch || w.name || null : null;
  }
  const proj = projects.find((p) => p.id === target.projectId);
  return proj ? `Direct agent, ${proj.name}` : "Direct agent";
}

/**
 * One subagent (or the parent link), as a header pill, a list row or a preview chip. Every
 * variant is a cell: the item (opens the agent, any worktree or project) and, as its SIBLING
 * (never nested in the role=button), the Detach button. Chips and rows both open and detach.
 */
export function SubagentItem({
  relation,
  target,
  self,
  state,
  variant,
  onOpen,
  api,
  onDetachRequest,
  onMenuRequest,
  confirmNode,
  confirmInline,
  chipKey,
  overflow,
  parentWord = true,
}: SubagentItemProps) {
  const isParent = relation === "parent";
  const label = sessionLabel(target);
  const hint = useLocationHint(target, self);
  const detachLabel = isParent ? `Leave parent ${label}` : `Detach ${label}`;
  const showDetachButton = !!api && !!onDetachRequest && !confirmNode && !confirmInline;
  // Chips ask through a small menu (Open / Detach); rows and header pills ask for the detach straight away.
  const menuRect = variant === "chip" ? onMenuRequest : undefined;
  const askFromMenu = menuRect ?? onDetachRequest;
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const longPressed = useRef(false);
  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => cancelPress, []);
  const open = () => {
    // The press that opened the menu must not also open the agent when the finger lifts.
    if (longPressed.current) {
      longPressed.current = false;
      return;
    }
    onOpen(target);
  };
  const itemEl = (
    <div
      role="button"
      tabIndex={0}
      data-variant={variant}
      className={[
        "chat-subagent-row__item",
        isParent ? "chat-subagent-row__item--parent" : "",
        !isParent && target.archivedAt ? "chat-subagent-row__item--archived" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-session-id={target.id}
      onClick={open}
      onPointerDown={
        menuRect
          ? (e) => {
              if (e.pointerType === "mouse") return;
              cancelPress();
              const el = e.currentTarget;
              press.current = {
                x: e.clientX,
                y: e.clientY,
                timer: window.setTimeout(() => {
                  press.current = null;
                  longPressed.current = true;
                  menuRect(el.getBoundingClientRect());
                }, LONG_PRESS_MS),
              };
            }
          : undefined
      }
      onPointerMove={
        menuRect
          ? (e) => {
              const p = press.current;
              if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_SLOP_PX) cancelPress();
            }
          : undefined
      }
      onPointerUp={menuRect ? cancelPress : undefined}
      onPointerCancel={menuRect ? cancelPress : undefined}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        } else if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && api && askFromMenu) {
          e.preventDefault();
          askFromMenu(e.currentTarget.getBoundingClientRect());
        }
      }}
      onContextMenu={
        api && askFromMenu
          ? (e) => {
              e.preventDefault();
              askFromMenu(e.currentTarget.getBoundingClientRect());
            }
          : undefined
      }
      title={
        isParent
          ? `Parent: ${label}${hint ? ` (${hint})` : ""}`
          : target.type === "agent"
            ? `${label} — ${statusPhrase(state, target.pendingApprovals, target.stateReason)}${hint ? ` (${hint})` : ""}`
            : label
      }
    >
      {isParent && variant === "header" ? (
        <span className="chat-subagent-row__arrow" aria-hidden="true">
          ↑
        </span>
      ) : null}
      {isParent && variant !== "header" && parentWord ? (
        <span className="chat-subagent-row__parent-word">
          <span className="chat-subagent-row__parent-text">Parent</span>
          <span className="chat-subagent-row__parent-arrow" aria-hidden="true">
            ↑
          </span>
        </span>
      ) : null}
      {target.type === "agent" ? (
        // Terminals have no idle/waiting lifecycle (docs/STATUS-INDICATORS.md): a dot would read "working" forever.
        <StatusDot status={sessionStatus(state, target.pendingApprovals, target.stateReason)} pr={null} />
      ) : null}
      <SessionModeIcon session={target} api={api} />
      <span className="chat-subagent-row__label" title={isParent ? label : undefined}>
        {isParent && variant === "header" ? `Parent · ${label}` : label}
      </span>
      {variant === "row" && hint ? <span className="chat-subagent-row__where">{hint}</span> : null}
      {variant === "row" && target.type === "agent" ? (
        <span
          className="chat-subagent-row__status"
          data-state={state}
          style={isNeedsApproval(state, target.pendingApprovals, target.stateReason) ? { color: "var(--status-waiting)" } : undefined}
        >
          {isNeedsApproval(state, target.pendingApprovals, target.stateReason) ? "Needs approval" : statusWord(state)}
        </span>
      ) : null}
    </div>
  );
  if (confirmInline) {
    return (
      <span className="chat-subagent-row__cell" data-variant={variant} data-chip-key={chipKey} data-overflow={overflow ? "true" : undefined}>
        <InlineDetachConfirm target={target} state={state} api={api} {...confirmInline} />
      </span>
    );
  }
  return (
    <span
      className="chat-subagent-row__cell"
      data-variant={variant}
      data-chip-key={chipKey}
      data-overflow={overflow ? "true" : undefined}
    >
      {itemEl}
      {showDetachButton ? (
        <button
          type="button"
          className="chat-subagent-row__delink"
          aria-label={detachLabel}
          title={detachLabel}
          onClick={(e) => {
            e.stopPropagation();
            onDetachRequest!(e.currentTarget.parentElement!.getBoundingClientRect());
          }}
        >
          <Unlink size={12} aria-hidden="true" />
        </button>
      ) : null}
      {confirmNode}
    </span>
  );
}

/** The row's status word ("Waiting for agent", "Working", "Idle", ...). */
export function statusWord(state: SessionState): string {
  const p = statusPhrase(state);
  return p.charAt(0).toUpperCase() + p.slice(1);
}

/** The list row while it asks: the row's own dot and icon, the question, then Detach / Cancel in place of its right end. */
function InlineDetachConfirm({
  target,
  state,
  api,
  label,
  confirmText,
  onConfirm,
  onCancel,
}: InlineConfirm & { target: Session; state: SessionState; api?: ApiInstance | undefined }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Cancel has focus: the safe answer is the default one.
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div
      className="chat-subagent-row__item chat-subagent-row__asking"
      data-variant="row"
      role="alertdialog"
      aria-label={label}
      data-session-id={target.id}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onCancel();
      }}
    >
      {target.type === "agent" ? <StatusDot status={sessionStatus(state, target.pendingApprovals, target.stateReason)} pr={null} /> : null}
      <SessionModeIcon session={target} api={api} />
      <span className="chat-subagent-row__label">{label}</span>
      <button type="button" className="chat-subagent-row__confirm-btn" onClick={onConfirm}>
        {confirmText}
      </button>
      <button type="button" ref={cancelRef} className="chat-subagent-row__cancel-btn" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
