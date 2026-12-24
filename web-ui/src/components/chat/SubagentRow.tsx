import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Plus } from "lucide-react";
import { Toast } from "@/components/ui/Toast";
import type { PrStatus, Session } from "@/api/types";
import type { ApiInstance } from "@/api";
import { useEventTargets, usePortalRoot } from "@/context/DemoEnv";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useIsMobile } from "@/hooks/useIsMobile";
import { DoneTag, StatusBadge } from "@/components/layout/StatusBadge";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { freezeOrder, orderChips } from "./SubagentChips";
import { SubagentItem, useLocationHint } from "./SubagentItem";
import { SubagentSheet } from "./SubagentSheet";
import { liveSubagents } from "@/hooks/useAgentActions";
import { openNewSubagent } from "@/lib/baseRoutes";
import { sessionLabel } from "@/lib/sessionLabel";
import { badgeFor } from "@/lib/statusBadge";
import { worktreePrStatus } from "@/lib/statusColor";
import {
  buildDescendantIndex,
  sessionStatus,
  workingDescendants,
  type WorktreeRolledUpStatus,
} from "@/lib/worktreeStatus";
import "./subagent.css";

/** Chips a wide pane shows; CSS drops to 1 under 680px and 0 under 500px (subagent.css). */
const MAX_CHIPS = 3;

/** The "Detach?" confirm, under the item that asked. Portaled so nothing in the bar clips it. */
function DetachConfirmPopup({
  rect,
  label,
  confirmText,
  onConfirm,
  onCancel,
}: {
  rect: DOMRect;
  label: string;
  confirmText: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const portalRoot = usePortalRoot();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState(rect.left);
  // Cancel has focus: the safe answer is the default one.
  useEffect(() => cancelRef.current?.focus(), []);
  useLayoutEffect(() => {
    const w = ref.current?.getBoundingClientRect().width ?? 0;
    setLeft(Math.max(4, Math.min(rect.left, window.innerWidth - w - 4)));
  }, [rect]);
  return createPortal(
    <div
      ref={ref}
      className="chat-subagent-row__confirm-popup"
      role="alertdialog"
      aria-label={label}
      style={{ position: "fixed", top: rect.bottom + 4, left }}
      onClick={(e) => e.stopPropagation()}
    >
      <span className="chat-subagent-row__confirm-label">{label}</span>
      <button
        type="button"
        className="chat-subagent-row__confirm-btn"
        onClick={(e) => {
          e.stopPropagation();
          onConfirm();
        }}
      >
        {confirmText}
      </button>
      <button
        type="button"
        ref={cancelRef}
        className="chat-subagent-row__cancel-btn"
        onClick={(e) => {
          e.stopPropagation();
          onCancel();
        }}
      >
        Cancel
      </button>
    </div>,
    portalRoot,
  );
}

export { ancestorIds } from "@/lib/sessionVisibility";

/**
 * Resolve a (possibly reset) session id FORWARD through `supersededBy` to its
 * live successor — the mirror of `ancestorIds`'s backward walk, used to find
 * a child's parent after the parent itself was reset (Decision 12).
 */
function resolveForward(id: string, byId: Map<string, Session>): Session | null {
  let cur = byId.get(id);
  const seen = new Set<string>();
  while (cur?.supersededBy && !seen.has(cur.id)) {
    seen.add(cur.id);
    const next = byId.get(cur.supersededBy);
    if (!next) break;
    cur = next;
  }
  return cur ?? null;
}

interface Kid {
  status: WorktreeRolledUpStatus;
  pr: PrStatus | null;
  /** Working agents anywhere under this one. */
  below: number;
  /** 0 needs you (the resolved red badge only), 1 working, 2 the rest. */
  rank: number;
}

/** One row of the overflow menu: status, harness, name, then "needs you" / "working" / where it lives. */
function KidRow({ child, self, kid, onPick }: { child: Session; self: Session; kid: Kid; onPick: () => void }) {
  const hint = useLocationHint(child, self);
  const own = kid.rank === 0 ? "needs you" : kid.rank === 1 ? "working" : (hint ?? "");
  const meta = [own, kid.below > 0 ? `${kid.below} working below` : ""].filter(Boolean).join(" · ");
  return (
    <button type="button" role="menuitem" className="agent-bar-menu__row" data-session-id={child.id} onClick={onPick}>
      <StatusBadge status={child.type === "agent" ? kid.status : "none"} pr={kid.pr} size={14} surface="menu">
        <SessionHarnessIcon session={child} size={14} />
      </StatusBadge>
      <span className="agent-bar-menu__name">{sessionLabel(child)}</span>
      {kid.status === "done" ? <DoneTag /> : null}
      <span className="agent-bar-menu__meta">{meta}</span>
    </button>
  );
}

/** The list behind the overflow button: every subagent, then "New subagent…". A bottom sheet on phones. */
function KidsMenu({
  anchor,
  count,
  children,
  onClose,
}: {
  anchor: DOMRect;
  count: number;
  children: ReactNode;
  onClose: (refocus: boolean) => void;
}) {
  const portalRoot = usePortalRoot();
  const { doc } = useEventTargets();
  const phone = useIsMobile();
  const ref = useRef<HTMLDivElement>(null);
  const items = () => Array.from(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
  useEffect(() => items()[0]?.focus(), []);
  useEffect(() => {
    const onDown = (e: Event) => {
      const t = e.target as HTMLElement;
      // The trigger toggles the menu itself.
      if (!ref.current?.contains(t) && !t.closest?.(".agent-bar__more")) onClose(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose(true);
    };
    doc.addEventListener("pointerdown", onDown, true);
    doc.addEventListener("keydown", onKey, true);
    return () => {
      doc.removeEventListener("pointerdown", onDown, true);
      doc.removeEventListener("keydown", onKey, true);
    };
  }, [doc, onClose]);
  return createPortal(
    <>
      {phone ? <div className="agent-bar-menu__scrim" onClick={() => onClose(false)} /> : null}
      <div
        ref={ref}
        className={`agent-bar-menu${phone ? " agent-bar-menu--sheet" : ""}`}
        role="menu"
        aria-label="Subagents"
        style={phone ? undefined : { top: anchor.bottom + 4, right: Math.max(8, window.innerWidth - anchor.right) }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const all = items();
          const at = all.indexOf(e.target as HTMLElement);
          all[(at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
        }}
      >
        <div className="agent-bar-menu__caption">Subagents · {count}</div>
        {children}
      </div>
    </>,
    portalRoot,
  );
}

export interface SubagentRowProps {
  /** The session this bar is for (the "self" side of the relationship). */
  session: Session;
  onOpen: (target: Session) => void;
  api?: ApiInstance;
  /** The bar's own middle: this agent's icon and name (and the attach button). */
  children?: ReactNode;
}

/**
 * The agent bar's links (Decision 12): `‹ parent /`, then this agent, then its subagent chips,
 * the overflow list and "+". Renders fragments, so it lives directly in the bar's flex row.
 */
export function SubagentRow({ session, onOpen, api, children: self }: SubagentRowProps) {
  const { win } = useEventTargets();
  const allSessions = useServerStore((s) => s.sessions);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  // `rect` is the item's box at click time — anchors the portaled DetachConfirmPopup.
  const [confirmDelink, setConfirmDelink] = useState<{ id: string; focusId: string; rect: DOMRect } | null>(null);
  // An item's actions (long press / right click / Menu key): Open and Detach, in a sheet or a small menu.
  const [menu, setMenu] = useState<{ relation: "child" | "parent"; target: Session; detachId: string; rect: DOMRect } | null>(null);
  const [kidsAnchor, setKidsAnchor] = useState<DOMRect | null>(null);
  // After a detach lands, focus goes to the chip that followed it.
  const [focusTick, setFocusTick] = useState(0);
  const pendingFocus = useRef<{ goneId: string; nextId: string | null } | null>(null);
  // A detach the daemon refused: the link is restored and this says so (with Try again).
  const [delinkFailed, setDelinkFailed] = useState<{ id: string; label: string } | null>(null);
  const portalRoot = usePortalRoot();
  const lineRef = useRef<HTMLSpanElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);

  const byId = useMemo(() => new Map(allSessions.map((s) => [s.id, s])), [allSessions]);
  const parent = useMemo(
    () => (session.parentSessionId ? resolveForward(session.parentSessionId, byId) : null),
    [session.parentSessionId, byId],
  );
  // A reset predecessor is replaced by its successor (Decision 7), so superseded rows are dropped.
  const children = useMemo(() => liveSubagents(session, allSessions), [session, allSessions]);

  const descendantIndex = useMemo(() => buildDescendantIndex(allSessions), [allSessions]);

  const kids = new Map<string, Kid>(
    children.map((c) => {
      const branch = c.worktreeId ? worktrees.find((w) => w.id === c.worktreeId)?.branch : undefined;
      const pr =
        c.type === "agent" && c.worktreeId && branch
          ? worktreePrStatus(allSessions.filter((x) => x.worktreeId === c.worktreeId), branch)
          : null;
      const status = sessionStatus(sessionStates[c.id] ?? c.state, c.pendingApprovals, c.stateReason);
      const shape = c.type === "agent" ? badgeFor(status, pr)?.shape : undefined;
      const below = workingDescendants(c, descendantIndex, sessionStates).length;
      return [c.id, { status, pr, below, rank: shape === "alert" ? 0 : shape === "spinner" ? 1 : 2 }];
    }),
  );

  // needs-you / working / rest, held still while the pointer or focus is in the chips or the list is open.
  const [holding, setHolding] = useState(false);
  const frozen = holding || kidsAnchor !== null;
  const orderRef = useRef<string[] | null>(null);
  const fresh = orderChips(children, (c) => kids.get(c.id)!.rank);
  const ordered = frozen ? freezeOrder(fresh, orderRef.current) : fresh;
  useEffect(() => {
    if (!frozen) orderRef.current = fresh.map((c) => c.id);
  });

  const cancelConfirm = useCallback(() => {
    const id = confirmDelink?.focusId;
    setConfirmDelink(null);
    if (!id) return;
    setTimeout(() => {
      lineRef.current?.ownerDocument.querySelector<HTMLElement>(`.agent-bar [data-session-id="${id}"]`)?.focus();
    }, 0);
  }, [confirmDelink?.focusId]);

  useEffect(() => {
    if (!confirmDelink) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest(".chat-subagent-row__confirm-popup")) setConfirmDelink(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelConfirm();
    };
    win.addEventListener("pointerdown", onPointerDown);
    win.addEventListener("keydown", onKeyDown);
    return () => {
      win.removeEventListener("pointerdown", onPointerDown);
      win.removeEventListener("keydown", onKeyDown);
    };
  }, [confirmDelink, cancelConfirm, win]);

  useEffect(() => {
    const p = pendingFocus.current;
    if (!p) return;
    // Not applied yet (or the daemon refused and the link came back).
    if (parent?.id === p.goneId || children.some((c) => c.id === p.goneId)) return;
    pendingFocus.current = null;
    const next = p.nextId
      ? lineRef.current?.querySelector<HTMLElement>(`[data-chip-key="${p.nextId}"] [data-session-id]`)
      : null;
    (next ?? moreRef.current)?.focus();
  }, [focusTick, parent, children]);

  async function handleDelink(id: string) {
    if (!api) return;
    const target = allSessions.find((s) => s.id === id);
    const prevParent = target?.parentSessionId ?? null;
    const goneId = id === session.id ? (parent?.id ?? id) : id;
    const at = ordered.findIndex((c) => c.id === goneId);
    const nextId = at >= 0 ? (ordered[at + 1]?.id ?? null) : null;
    useServerStore.getState().applySessionUpdated(id, { parentSessionId: null });
    try {
      await api.delinkSession(id);
      pendingFocus.current = { goneId, nextId };
      setFocusTick((t) => t + 1);
    } catch {
      useServerStore.getState().applySessionUpdated(id, { parentSessionId: prevParent });
      const other = id === session.id ? parent : target;
      setDelinkFailed({ id, label: other ? sessionLabel(other) : "agent" });
    } finally {
      setConfirmDelink(null);
    }
  }

  const renderItem = (relation: "child" | "parent", target: Session, index?: number) => {
    const detachId = relation === "parent" ? session.id : target.id;
    const askLabel = relation === "parent" ? `Leave parent ${sessionLabel(target)}?` : `Detach ${sessionLabel(target)}?`;
    return (
      <SubagentItem
        relation={relation}
        target={target}
        self={session}
        variant={relation === "parent" ? "crumb" : "chip"}
        index={index}
        below={kids.get(target.id)?.below}
        onOpen={onOpen}
        api={api}
        onDetachRequest={(rect) => {
          setMenu(null);
          setConfirmDelink({ id: detachId, focusId: target.id, rect });
        }}
        onMenuRequest={(rect) => {
          setConfirmDelink(null);
          setMenu({ relation, target, detachId, rect });
        }}
        confirmNode={
          confirmDelink?.id === detachId ? (
            <DetachConfirmPopup
              rect={confirmDelink.rect}
              label={askLabel}
              confirmText={relation === "parent" ? "Leave" : "Detach"}
              onConfirm={() => void handleDelink(detachId)}
              onCancel={cancelConfirm}
            />
          ) : null
        }
      />
    );
  };

  const n = ordered.length;
  /** The most urgent status among the agents hidden once `shown` chips are on screen. */
  const hiddenBadge = (shown: number, cls: string) => {
    const hidden = ordered.slice(shown).map((c) => kids.get(c.id)!);
    const top = [...hidden].sort((a, b) => a.rank - b.rank)[0];
    if (!top || top.rank > 1) return null;
    return (
      <span className={cls} data-testid={top.rank === 0 ? "subagent-urgent" : undefined} aria-hidden="true">
        <StatusBadge status={top.status} pr={top.pr} size={10} surface="tab">
          <span className="agent-bar__kst" />
        </StatusBadge>
      </span>
    );
  };
  const closeKids = useCallback((refocus: boolean) => {
    setKidsAnchor(null);
    if (refocus) moreRef.current?.focus();
  }, []);
  const newSubagent = () => openNewSubagent(session.id);

  return (
    <>
      {delinkFailed
        ? createPortal(
            <Toast className="chat-subagent-row__toast" onDismiss={() => setDelinkFailed(null)}>
              {`Couldn't detach ${delinkFailed.label}. It is still linked.`}{" "}
              <button
                type="button"
                className="toast__action"
                onClick={() => {
                  const id = delinkFailed.id;
                  setDelinkFailed(null);
                  void handleDelink(id);
                }}
              >
                Try again
              </button>
            </Toast>,
            portalRoot,
          )
        : null}
      {menu ? (
        <SubagentSheet
          relation={menu.relation}
          target={menu.target}
          state={sessionStates[menu.target.id] ?? menu.target.state}
          rect={menu.rect}
          api={api}
          onOpen={onOpen}
          onDetach={() => {
            const id = menu.detachId;
            setMenu(null);
            void handleDelink(id);
          }}
          onClose={() => {
            const id = menu.target.id;
            setMenu(null);
            queueMicrotask(() =>
              lineRef.current?.ownerDocument.querySelector<HTMLElement>(`.agent-bar [data-session-id="${id}"]`)?.focus(),
            );
          }}
        />
      ) : null}
      {parent ? (
        <>
          <span className="agent-bar__crumb">{renderItem("parent", parent)}</span>
          <span className="agent-bar__slash" aria-hidden="true">/</span>
        </>
      ) : null}
      {self}
      <span className="agent-bar__grow" />
      {n > 0 ? (
        <span
          ref={lineRef}
          className="agent-bar__kids"
          data-testid="subagent-chips"
          onPointerEnter={() => setHolding(true)}
          onPointerLeave={() => setHolding(false)}
          onFocus={() => setHolding(true)}
          onBlur={() => setHolding(false)}
        >
          <span className="agent-bar__kids-label">
            {session.vibeId && ordered.every((c) => !c.vibeId && c.type === "agent") ? "Reports here" : "Subagents"}
          </span>
          {ordered.slice(0, MAX_CHIPS).map((c, i) => (
            <Fragment key={c.id}>{renderItem("child", c, i)}</Fragment>
          ))}
          <button
            type="button"
            ref={moreRef}
            className={`agent-bar__more${n <= MAX_CHIPS ? " agent-bar__more--mid" : ""}${n <= 1 ? " agent-bar__more--narrow" : ""}`}
            title={`All ${n} subagent${n === 1 ? "" : "s"}`}
            aria-label={`All ${n} subagent${n === 1 ? "" : "s"}`}
            aria-haspopup="menu"
            aria-expanded={kidsAnchor !== null}
            onClick={(e) => setKidsAnchor(kidsAnchor ? null : e.currentTarget.getBoundingClientRect())}
          >
            {hiddenBadge(MAX_CHIPS, "agent-bar__w3")}
            {hiddenBadge(1, "agent-bar__w1")}
            {hiddenBadge(0, "agent-bar__w0")}
            <span className="agent-bar__w3">+{Math.max(0, n - MAX_CHIPS)}</span>
            <span className="agent-bar__w1">+{Math.max(0, n - 1)}</span>
            <span className="agent-bar__w0">
              {n} subagent{n === 1 ? "" : "s"}
            </span>
            <ChevronDown size={10} aria-hidden="true" />
          </button>
        </span>
      ) : null}
      {n > 0 ? (
        <button
          type="button"
          className="agent-bar__ib"
          title={`New subagent under ${sessionLabel(session)}`}
          aria-label="New subagent"
          onClick={newSubagent}
        >
          <Plus size={14} aria-hidden="true" />
        </button>
      ) : null}
      {kidsAnchor && n > 0 ? (
        <KidsMenu anchor={kidsAnchor} count={n} onClose={closeKids}>
          {ordered.map((c) => (
            <KidRow
              key={c.id}
              child={c}
              self={session}
              kid={kids.get(c.id)!}
              onPick={() => {
                closeKids(false);
                onOpen(c);
              }}
            />
          ))}
          <hr className="agent-bar-menu__sep" />
          <button
            type="button"
            role="menuitem"
            className="agent-bar-menu__row"
            onClick={() => {
              closeKids(false);
              newSubagent();
            }}
          >
            <Plus size={14} aria-hidden="true" />
            <span className="agent-bar-menu__name">New subagent…</span>
          </button>
        </KidsMenu>
      ) : null}
    </>
  );
}
