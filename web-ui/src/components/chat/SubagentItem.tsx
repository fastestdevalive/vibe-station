import { useEffect, useRef, type ReactNode } from "react";
import { ChevronLeft, Unlink } from "lucide-react";
import type { Session, SessionState } from "@/api/types";
import type { ApiInstance } from "@/api";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { PlacePrefix } from "@/components/shared/PlacedName";
import { usePlaceNames } from "@/hooks/usePlaceLabel";
import { useServerStore } from "@/hooks/useServerStore";
import { useVibesStore } from "@/store/vibesStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { placeLabel, samePlace } from "@/lib/placeLabel";
import { sessionLabel } from "@/lib/sessionLabel";
import { useSessionStatus } from "@/lib/statusBadge";
import { isNeedsApproval } from "@/lib/worktreeStatus";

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
 * - `chip`: one subagent in the agent bar: status-badged harness icon and name.
 * - `crumb`: the parent, as the bar's back link: chevron, place, harness icon, name (no status).
 * A chip has its place in front when it lives elsewhere; the crumb always does (place and parent are one link), unless
 * something before it already says where that is (`placed`).
 */
export type SubagentItemVariant = "chip" | "crumb";

export interface SubagentItemProps {
  relation: "child" | "parent";
  target: Session;
  /** The session whose bar this is (worktree boundary + parent-link wording). */
  self: Session;
  variant: SubagentItemVariant;
  onOpen: (target: Session) => void;
  api?: ApiInstance | undefined;
  /** Ask to detach `target` (opens the confirm popup, owned by `SubagentRow`). */
  onDetachRequest?: ((rect: DOMRect) => void) | undefined;
  /** Ask to open the item's action menu (long press, right click, the Menu key). */
  onMenuRequest?: ((rect: DOMRect) => void) | undefined;
  /** The confirm popup, when it is open for this item. */
  confirmNode?: ReactNode;
  /** Position in the chip order: the pane's width decides how many show (CSS). */
  index?: number | undefined;
  /** Working agents anywhere under this one (chips only). */
  below?: number | undefined;
  /** Something before this item already says where `self` lives. */
  placed?: boolean | undefined;
}

/** Hold this long (ms) on a touch chip to open its menu. */
export const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/**
 * Where `target` lives, when it is not the same place: the branch for another worktree, "Direct
 * agent, <project>" for a direct agent of another project, the folder for another folder.
 */
export function useLocationHint(target: Session, self: Session): string | null {
  const worktrees = useServerStore((s) => s.worktrees);
  const projects = useServerStore((s) => s.projects);
  const vibes = useVibesStore((s) => s.vibes);
  const sameVibe = (target.vibeId ?? null) === (self.vibeId ?? null);
  if (sameVibe && target.worktreeId === self.worktreeId && target.projectId === self.projectId) {
    return (target.dir ?? "") === (self.dir ?? "") ? null : target.dir || "root";
  }
  if (target.worktreeId) {
    const w = worktrees.find((x) => x.id === target.worktreeId);
    return w ? w.branch || w.name || null : null;
  }
  if (target.vibeId) {
    const vibe = vibes.find((v) => v.id === target.vibeId);
    return vibe ? `Vibe, ${vibe.name}` : "Vibe";
  }
  const proj = projects.find((p) => p.id === target.projectId);
  return proj ? `Direct agent, ${proj.name}` : "Direct agent";
}

/**
 * One subagent chip, or the parent's back link. A cell: the item (opens the agent, any worktree or
 * project) and, as its SIBLING (never nested in the role=button), the Detach button shown on hover.
 */
export function SubagentItem({
  relation,
  target,
  self,
  variant,
  onOpen,
  api,
  onDetachRequest,
  onMenuRequest,
  confirmNode,
  index,
  below = 0,
  placed,
}: SubagentItemProps) {
  const isParent = relation === "parent";
  const label = sessionLabel(target);
  const hint = useLocationHint(target, self);
  const names = usePlaceNames();
  // The parent comes first in the bar, so its place is said in full.
  const said = samePlace(target, self) && (!isParent || placed);
  const place = said ? null : placeLabel(target, names, isParent ? undefined : self);
  const { status, pr } = useSessionStatus(target);
  const state = useWorkspaceStore((s) => s.sessionStates[target.id]) ?? target.state;
  const detachLabel = isParent ? `Leave parent ${label}` : `Detach ${label}`;
  const showDetachButton = !!api && !!onDetachRequest && !confirmNode;
  // Right click / long press asks through a small menu (Open / Detach).
  const menuRect = onMenuRequest;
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
      data-away={place ? "" : undefined}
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
          ? `Back to ${label}${hint ? ` (${hint})` : ""}. ${sessionLabel(self)} reports to it.`
          : target.type === "agent"
            ? `${label} — ${statusPhrase(state, target.pendingApprovals, target.stateReason)}${hint ? ` (${hint})` : ""}`
            : label
      }
    >
      {variant === "crumb" ? <ChevronLeft size={14} className="agent-bar__chev" aria-hidden="true" /> : null}
      {place ? <PlacePrefix place={place} /> : null}
      {variant === "chip" && target.type === "agent" ? (
        // Terminals have no idle/waiting lifecycle (docs/STATUS-INDICATORS.md): a badge would read "working" forever.
        <StatusBadge status={status} pr={pr} size={12} surface="tab">
          <SessionHarnessIcon session={target} size={12} />
        </StatusBadge>
      ) : (
        <SessionHarnessIcon session={target} size={12} />
      )}
      <span className="chat-subagent-row__label">{label}</span>
      {variant === "chip" && below > 0 ? (
        <span className="chat-subagent-row__where" title={`${below} working below`}>
          · {below} working
        </span>
      ) : null}
    </div>
  );
  return (
    <span className="chat-subagent-row__cell" data-variant={variant} data-chip-key={target.id} data-i={index}>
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
