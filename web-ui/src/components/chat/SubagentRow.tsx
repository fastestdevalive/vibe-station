import { usePortalRoot } from "../../context/DemoEnv";
import { useEventTargets } from "@/context/DemoEnv";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot } from "lucide-react";
import { Toast } from "@/components/ui/Toast";
import type { Session, SessionState } from "@/api/types";
import type { ApiInstance } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore, DEFAULT_WORKTREE_LAYOUT, type TileKind } from "@/hooks/useStore";
import "./subagent.css";
import { StatusDot } from "@/components/layout/StatusDot";
import { DockRow } from "./dock/DockRow";
import { useChatDock } from "./dock/dockContext";
import { SubagentChips, freezeOrder, orderChips } from "./SubagentChips";
import { SubagentItem, statusPhrase } from "./SubagentItem";
import { SubagentSheet } from "./SubagentSheet";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useFitChips } from "./useFitChips";
import { sessionLabel } from "@/lib/sessionLabel";
import { ancestorIds } from "@/lib/sessionVisibility";
import {
  buildDescendantIndex,
  sessionStatus,
  workingDescendants,
} from "@/lib/worktreeStatus";

const MAX_ROWS = 5;

/**
 * Every id a live child might still carry as its `parentSessionId` — the
 * parent's own id plus every archived predecessor found by walking
 * `supersededBy` BACKWARDS (Decision 7). Without this, a parent reset mints
 * a new id and the child-row list goes empty even though the children never
 * moved.
 */
/**
 * The "Detach?" confirm popup for a CHIP (board 2c): ABOVE the chip, kept inside the dock card (its
 * left edge is clamped to `bounds`, the card's box). Portaled to the portal root and positioned from
 * the chip's `rect` captured at click time, so nothing between it and the composer can clip or cover it
 * (a plain `position: absolute` child relied on `z-index` alone and broke when a stacking context appeared).
 * List rows do NOT use this: they ask in place (`SubagentItem`'s `confirmInline`).
 */
function DetachConfirmPopup({
  rect,
  bounds,
  label,
  confirmText,
  onConfirm,
  onCancel,
}: {
  rect: DOMRect;
  bounds: DOMRect | null;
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
    const min = (bounds?.left ?? 0) + 4;
    const max = (bounds?.right ?? window.innerWidth) - w - 4;
    setLeft(Math.max(min, Math.min(rect.left, max)));
  }, [rect, bounds]);
  return createPortal(
    <div
      ref={ref}
      className="chat-subagent-row__confirm-popup"
      role="alertdialog"
      aria-label={label}
      style={{ position: "fixed", bottom: window.innerHeight - rect.top + 4, left }}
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

export interface SubagentRowProps {
  /** The session this row-group is anchored on (the "self" side of the relationship). */
  session: Session;
  onOpen: (target: Session) => void;
  api?: ApiInstance;
  /** `"header"` (default) = the original inline DOM used by `AgentPaneSlot`;
   *  `"dock"` = one `DockRow` (chips) whose open list holds the full rows. */
  variant?: "dock" | "header";
}

/**
 * Renders BOTH directions of the parent/child relationship for one session
 * (Decision 12): the parent's list of live children (subagent-ux-v2 CUJ 1),
 * and — when `session` itself has a parent — a single "↑ Parent" link above
 * them. Nothing renders when there is nothing to show.
 */
export function SubagentRow({ session, onOpen, api, variant = "header" }: SubagentRowProps) {
  const { win } = useEventTargets();
  const allSessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  // `rect` is the chip's bounding box, captured at click time — anchors the
  // portaled DetachConfirmPopup (see that component's comment).
  const [confirmDelink, setConfirmDelink] = useState<{ id: string; focusId: string; rect: DOMRect; bounds: DOMRect | null; via: "row" | "chip" } | null>(null);
  // A chip's actions (long press / right click / Menu key): Open and Detach, in a sheet or a small menu.
  const [menu, setMenu] = useState<{ relation: "child" | "parent"; target: Session; detachId: string; rect: DOMRect } | null>(null);
  // After a detach lands, focus goes to the item that followed it (see `focusAfterDetach`).
  const [focusTick, setFocusTick] = useState(0);
  const pendingFocus = useRef<{ goneId: string; nextId: string | null } | null>(null);
  const touch = useMediaQuery("(pointer: coarse)");
  // A detach the daemon refused: the link is restored and this says so (with Try again).
  const [delinkFailed, setDelinkFailed] = useState<{ id: string; label: string } | null>(null);
  const portalRoot = usePortalRoot();

  const byId = useMemo(() => new Map(allSessions.map((s) => [s.id, s])), [allSessions]);
  // Built once per session list; the per-render walk below only reads live
  // states at the end, so a `sessionStates` tick never re-scans the list.
  const descendantIndex = useMemo(() => buildDescendantIndex(allSessions), [allSessions]);

  const parent = useMemo(() => {
    if (!session.parentSessionId) return null;
    return resolveForward(session.parentSessionId, byId);
  }, [session.parentSessionId, byId]);

  const children = useMemo(() => {
    const ancestors = ancestorIds(session, allSessions);
    return allSessions.filter(
      (s) =>
        s.id !== session.id &&
        s.parentSessionId &&
        ancestors.has(s.parentSessionId) &&
        // A reset predecessor is replaced by its successor (Decision 7) —
        // the successor carries the SAME parentSessionId forward (1.4) and
        // shows on its own merits, so a superseded row would be a duplicate.
        !s.supersededBy,
    );
  }, [session, allSessions]);

  // Cancel / Esc of a Detach confirm: focus goes back to the item that asked (chip or list row),
  // so the next Esc still reaches the list instead of <body>.
  const lineRef = useRef<HTMLSpanElement>(null);
  const cancelConfirm = useCallback(() => {
    // Focus returns to the item that asked: for a Parent chip `id` is the CURRENT session (the one being
    // detached), which has no chip/row of its own, so `focusId` names the parent target instead.
    const id = confirmDelink?.focusId;
    setConfirmDelink(null);
    if (!id) return;
    setTimeout(() => {
      const doc = lineRef.current?.ownerDocument;
      const el =
        lineRef.current?.querySelector<HTMLElement>(`[data-chip-key="${id}"]:not([data-overflow]) [data-session-id]`) ??
        doc?.querySelector<HTMLElement>(`[data-dock-list="subagents"] [data-session-id="${id}"]`) ??
        lineRef.current?.querySelector<HTMLElement>(`[data-session-id="${id}"]`);
      el?.focus();
    }, 0);
  }, [confirmDelink?.focusId, lineRef]);

  useEffect(() => {
    if (!confirmDelink) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest(".chat-subagent-row__confirm-popup, .chat-subagent-row__asking")) {
        setConfirmDelink(null);
      }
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
  }, [confirmDelink, cancelConfirm]);

  const statusFor = (s: Session): SessionState => sessionStates[s.id] ?? s.state;

  // Dock variant: preview chips (parent first, then needs-you / working / rest). The order is held
  // still while the pointer or focus is in the chips or the list is open, so nothing moves under a
  // finger; the split between "fits" and "+N" follows the line's width.
  const dock = useChatDock();
  const listOpen = dock?.openId === "subagents";
  const [holding, setHolding] = useState(false);
  const frozen = holding || listOpen;
  const orderRef = useRef<string[] | null>(null);
  const fresh = orderChips(children, statusFor);
  const orderedChildren = frozen ? freezeOrder(fresh, orderRef.current) : fresh;
  useEffect(() => {
    if (!frozen) orderRef.current = fresh.map((c) => c.id);
  });
  const lineEntries: Array<{ relation: "child" | "parent"; target: Session }> = [
    ...(parent ? [{ relation: "parent" as const, target: parent }] : []),
    ...orderedChildren.map((target) => ({ relation: "child" as const, target })),
  ];
  const fit = useFitChips(lineRef, variant === "dock" ? lineEntries.map((e) => e.target.id) : []);
  const hiddenChildren = lineEntries.slice(fit).map((e) => e.target);
  // On touch the icon and title open the FULL list even when every chip fits, so Detach is always
  // reachable (a chip's hover Detach does not exist there). It lists the parent and every agent.
  const listChildren = touch ? lineEntries.map((e) => e.target) : hiddenChildren;
  const hasList = listChildren.length > 0;

  // +N shrank to nothing (the pane got wider): the list it opened has nothing left to show.
  const closeList = dock && dock.openId === "subagents" ? () => dock.setOpenId(null) : null;
  useEffect(() => {
    if (variant !== "dock" || !listOpen || hasList || !closeList) return;
    closeList();
    const chips = lineRef.current?.querySelectorAll<HTMLElement>("[data-chip-key]:not([data-overflow])");
    chips?.[chips.length - 1]?.focus();
  });

  // Focus after a detach: the next chip / row, else `+N`, else the composer.
  useEffect(() => {
    const p = pendingFocus.current;
    if (!p) return;
    const root = lineRef.current?.ownerDocument;
    const stillThere = (id: string) => lineEntries.some((e) => e.target.id === id);
    if (stillThere(p.goneId)) return; // not applied yet (or the daemon refused and the link came back)
    pendingFocus.current = null;
    const pick = (id: string | null): HTMLElement | null =>
      id && root
        ? (lineRef.current?.querySelector<HTMLElement>(`[data-chip-key="${id}"]:not([data-overflow]) [data-session-id]`) ??
          root.querySelector<HTMLElement>(`[data-dock-list="subagents"] [data-session-id="${id}"]`))
        : null;
    const next =
      pick(p.nextId) ??
      lineRef.current?.querySelector<HTMLElement>(".chat-dock-row__plus") ??
      null;
    if (next) next.focus();
    else dock?.focusComposer?.();
  }, [focusTick, lineEntries, dock]);

  if (!parent && children.length === 0) return null;

  const visibleChildren = children.slice(0, MAX_ROWS);
  const overflow = children.length - visibleChildren.length;

  async function handleDelink(id: string) {
    if (!api) return;
    const target = allSessions.find((s) => s.id === id);
    const prevParent = target?.parentSessionId ?? null;
    // The chip / row that goes, and the one after it (in the list when it is open, else on the line).
    const goneId = id === session.id ? (parent?.id ?? id) : id;
    const order = (listOpen ? [...(parent ? [parent] : []), ...listChildren.filter((h) => h.id !== parent?.id)] : lineEntries.map((e) => e.target)).map((t) => t.id);
    const at = order.indexOf(goneId);
    const nextId = at >= 0 ? (order[at + 1] ?? null) : null;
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

  /** One item (parent link or child) in the given shape; the confirm popup rides with the item it is for. */
  const renderItem = (
    relation: "child" | "parent",
    target: Session,
    itemVariant: "header" | "row" | "chip",
    extra?: { chipKey: string; overflow: boolean },
  ) => {
    const detachId = relation === "parent" ? session.id : target.id;
    const confirming = confirmDelink?.id === detachId;
    const askLabel = relation === "parent" ? `Leave parent ${sessionLabel(target)}?` : `Detach ${sessionLabel(target)}?`;
    const confirmText = relation === "parent" ? "Leave" : "Detach";
    return (
      <SubagentItem
        key={target.id}
        relation={relation}
        target={target}
        self={session}
        state={statusFor(target)}
        variant={itemVariant}
        onOpen={onOpen}
        api={api}
        onDetachRequest={(rect) => {
          setMenu(null);
          setConfirmDelink({
            id: detachId,
            focusId: target.id,
            rect,
            via: itemVariant === "row" ? "row" : "chip",
            bounds: lineRef.current?.closest(".chat-dock-row, .chat-dock")?.getBoundingClientRect() ?? null,
          });
        }}
        onMenuRequest={
          itemVariant === "chip"
            ? (rect) => {
                setConfirmDelink(null);
                setMenu({ relation, target, detachId, rect });
              }
            : undefined
        }
        confirmInline={
          confirming && itemVariant === "row" && confirmDelink?.via === "row"
            ? { label: askLabel, confirmText, onConfirm: () => void handleDelink(detachId), onCancel: cancelConfirm }
            : undefined
        }
        confirmNode={
          confirming && confirmDelink && confirmDelink.via !== "row" && itemVariant !== "row" && !extra?.overflow ? (
            <DetachConfirmPopup
              rect={confirmDelink.rect}
              bounds={confirmDelink.bounds}
              label={askLabel}
              confirmText={confirmText}
              onConfirm={() => void handleDelink(detachId)}
              onCancel={cancelConfirm}
            />
          ) : null
        }
        parentWord={children.length > 0}
        {...(extra ? { chipKey: extra.chipKey, overflow: extra.overflow } : {})}
      />
    );
  };

  /** A child as a list row, with its "N working below" badge (never nested in the role=button row). */
  const renderChildRow = (child: Session, itemVariant: "header" | "row", relation: "child" | "parent" = "child") => {
    const sameWorktree = child.worktreeId === session.worktreeId;
    // Working agents further down this child's subtree (grandchildren and below), with the same
    // filter/scope as the worktree dot. A separate badge, so the child's OWN dot keeps its lifecycle.
    const workingBelow =
      relation === "child" && sameWorktree && child.type === "agent"
        ? workingDescendants(child, descendantIndex, sessionStates as Record<string, SessionState>)
        : [];
    // Always wrapped, so the row keeps its tree position (and focus) when the badge comes and goes.
    const target = workingBelow[0];
    const badgeLabel = target
      ? `${workingBelow.length} working below ${sessionLabel(child)}, open ${sessionLabel(target)}`
      : "";
    return (
      <span key={child.id} className="chat-subagent-row__group">
        {renderItem(relation, child, itemVariant)}
        {target ? (
          <button
            type="button"
            className="chat-subagent-row__below"
            aria-label={badgeLabel}
            title={badgeLabel}
            onClick={(e) => {
              e.stopPropagation();
              onOpen(target);
            }}
          >
            {workingBelow.length} working below
          </button>
        ) : null}
      </span>
    );
  };

  const toast = delinkFailed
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
    : null;

  if (variant === "dock") {
    const workingCount = children.filter((c) => statusFor(c) === "working").length;
    const needsYou = children.filter((c) => statusFor(c) === "waiting_for_human").length;
    const summary =
      children.length === 0
        ? "Parent link"
        : `${children.length} ${children.length === 1 ? "subagent" : "subagents"}${
            workingCount ? `, ${workingCount} working` : ""
          }${needsYou ? `, ${needsYou} waiting` : ""}`;
    const countLabel =
      children.length === 0 && parent
        ? `Parent ${sessionLabel(parent)}`
        : `${summary}${parent ? `, parent ${sessionLabel(parent)}` : ""}`;
    return (
      <>
      {toast}
      {menu ? (
        <SubagentSheet
          relation={menu.relation}
          target={menu.target}
          state={statusFor(menu.target)}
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
            // Back to the chip the menu came from.
            queueMicrotask(() =>
              lineRef.current?.querySelector<HTMLElement>(`[data-chip-key="${id}"] [data-session-id]`)?.focus(),
            );
          }}
        />
      ) : null}
      <DockRow
        id="subagents"
        className="chat-subagent-row"
        icon={<Bot size={14} aria-hidden="true" />}
        title={children.length > 0 ? "Subagents" : "Parent"}
        label={null}
        // In the count form the +N button already carries the count (icon + title + count, board DockPhone).
        count={children.length > 0 && fit !== 0 ? `${children.length}` : undefined}
        ariaLabel={`Subagents: ${summary}`}
        hasList={hasList}
        interactive={hasList}
        renderHead={({ open, toggle }) => (
          <SubagentChips
            lineRef={lineRef}
            hidden={hiddenChildren}
            urgent={(fit === 0 ? children : hiddenChildren).some((h) => statusFor(h) === "waiting_for_human")}
            open={open}
            countForm={fit === 0}
            total={children.length}
            parentState={parent ? statusFor(parent) : null}
            countLabel={countLabel}
            onToggle={toggle}
            onHold={setHolding}
          >
            {lineEntries.map((e, i) => (
              <Fragment key={e.target.id}>
                {renderItem(e.relation, e.target, "chip", { chipKey: e.target.id, overflow: i >= fit })}
                {e.relation === "parent" && i === 0 && fit > 1 && lineEntries.length > 1 ? (
                  <span className="chat-subagent-row__sep" aria-hidden="true" />
                ) : null}
              </Fragment>
            ))}
          </SubagentChips>
        )}
      >
        <div className="chat-subagent-row__list-body">
          {parent ? renderChildRow(parent, "row", "parent") : null}
          {listChildren.filter((h) => h.id !== parent?.id).map((h) => renderChildRow(h, "row"))}
        </div>
      </DockRow>
      </>
    );
  }

  return (
    <div className="chat-subagent-row">
      {toast}
      {parent ? renderItem("parent", parent, "header") : null}
      {visibleChildren.length > 0 ? <span className="chat-subagent-row__caption">Subagents:</span> : null}
      {visibleChildren.map((child) => renderChildRow(child, "header"))}
      {overflow > 0 ? <span className="chat-subagent-row__more">+{overflow} more</span> : null}
    </div>
  );
}

/**
 * Tap behavior (Decision 6): inside the same worktree (or the same project's direct agents) a
 * tile in workspace-canvas mode, else a tab switch. Any other agent (another worktree, another
 * project, a direct agent) is reached by NAVIGATING to its route (the URL-sync hooks activate
 * it and its worktree), so no pane remounts through a store-only switch. Exported separately
 * from the component so callers supply the store actions and `navigate` (`useOpenSubagent`).
 */
export type OpenSubagentStore = {
  layoutByWorktree: ReturnType<typeof useWorkspaceStore.getState>["layoutByWorktree"];
  workspaceDocs: ReturnType<typeof useWorkspaceStore.getState>["workspaceDocs"];
  insertTileIntoWorkspaceDoc: ReturnType<typeof useWorkspaceStore.getState>["insertTileIntoWorkspaceDoc"];
  insertTileIntoScratchCanvas: ReturnType<typeof useWorkspaceStore.getState>["insertTileIntoScratchCanvas"];
  setActiveSession: ReturnType<typeof useWorkspaceStore.getState>["setActiveSession"];
  setActiveTerminalSession: ReturnType<typeof useWorkspaceStore.getState>["setActiveTerminalSession"];
};

/** The route that shows `target` (worktree agent, project direct agent, or standalone direct session). */
export function routeForSession(target: Session): string {
  if (target.worktreeId) return target.type === "terminal" ? `/worktree/${target.worktreeId}` : `/worktree/${target.worktreeId}/${target.id}`;
  if (target.projectId) return target.type === "terminal" ? `/project/${target.projectId}` : `/project/${target.projectId}/${target.id}`;
  return `/session/${target.id}`;
}

export function openSubagentSession(
  target: Session,
  from: Session,
  store: OpenSubagentStore,
  navigate?: (to: string) => void,
): void {
  const sameContext =
    target.worktreeId === from.worktreeId && (target.worktreeId != null || target.projectId === from.projectId);
  if (!sameContext) {
    if (!navigate) return;
    const activate: TileKind = target.type === "terminal" ? "terminal" : "agent";
    // A workspace-canvas layout of the target worktree gets its tile before we arrive (idempotent).
    const wt = target.worktreeId;
    const layout = wt ? (store.layoutByWorktree[wt] ?? DEFAULT_WORKTREE_LAYOUT) : DEFAULT_WORKTREE_LAYOUT;
    if (wt && layout.layoutMode === "workspace") {
      if (layout.activeWorkspaceId && store.workspaceDocs[layout.activeWorkspaceId]) {
        store.insertTileIntoWorkspaceDoc(layout.activeWorkspaceId, activate, target.id, wt);
      } else {
        store.insertTileIntoScratchCanvas(wt, activate, target.id, wt);
      }
    }
    navigate(routeForSession(target));
    if (target.type === "terminal") {
      // The terminal slot is keyed by the ACTIVE context, which only exists once the route applied.
      const key = target.worktreeId ?? target.projectId;
      const apply = () => {
        const st = useWorkspaceStore.getState();
        if ((st.activeWorktreeId ?? st.activeDirectContextId) !== key) return false;
        store.setActiveTerminalSession(target.id);
        return true;
      };
      if (!apply()) {
        const unsub = useWorkspaceStore.subscribe(() => {
          if (apply()) unsub();
        });
        setTimeout(unsub, 5000);
      }
    }
    return;
  }
  const worktreeId = from.worktreeId;
  const layout = worktreeId ? (store.layoutByWorktree[worktreeId] ?? DEFAULT_WORKTREE_LAYOUT) : DEFAULT_WORKTREE_LAYOUT;
  // The active-slot switch runs in BOTH layout modes. In workspace mode the tile insert is
  // idempotent, and `useServerSync` already auto-inserts a tile for every spawned child, so
  // without the switch the common case (parent already tiled) would be a silent no-op.
  const activate: TileKind = target.type === "terminal" ? "terminal" : "agent";
  if (activate === "terminal") store.setActiveTerminalSession(target.id);
  else store.setActiveSession(target.id);
  if (worktreeId && layout.layoutMode === "workspace") {
    if (layout.activeWorkspaceId && store.workspaceDocs[layout.activeWorkspaceId]) {
      store.insertTileIntoWorkspaceDoc(layout.activeWorkspaceId, activate, target.id, target.worktreeId ?? undefined);
    } else {
      store.insertTileIntoScratchCanvas(worktreeId, activate, target.id, target.worktreeId ?? undefined);
    }
  }
}
