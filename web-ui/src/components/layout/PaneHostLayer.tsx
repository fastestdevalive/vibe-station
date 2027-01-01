import { createPortal } from "react-dom";
import { useWaitingAgent } from "@/components/map/motion/pendingPane";
import type { ReactNode } from "react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { focusPane } from "@/lib/focusPane";
import { useClaimedPaneKeys, usePaneOutletElement, usePaneOutletSource } from "./paneOutlets";

/**
 * agent:<sessionId> | terminal:<sessionId> | tools:<worktreeId>
 *
 * Identifies a permanently-mounted live pane. See PaneOutletRegistry
 * (paneOutlets.tsx) for how a pane's rendered output finds its way to
 * wherever it should currently be displayed.
 */
export type PaneKey = `agent:${string}` | `terminal:${string}` | `tools:${string}`;

/**
 * Kill switch for lazy pane mounting (item 5b). Set
 * `VITE_EAGER_PANE_MOUNT=1` at build time, or
 * `localStorage["vst:eagerPaneMount"] = "1"` at runtime, to restore the old
 * behavior of mounting every candidate pane up front. Read once at module load
 * so it can't flip mid-session and churn mounts; a reload applies the change.
 *
 * This exists because lazy mounting touches the codebase's hardest-documented
 * invariant (the permanently-mounted pane rule below); the alternative is a
 * single-commit revert.
 */
const EAGER_PANE_MOUNT: boolean = (() => {
  try {
    if (import.meta.env?.VITE_EAGER_PANE_MOUNT === "1") return true;
    return globalThis.localStorage?.getItem("vst:eagerPaneMount") === "1";
  } catch {
    return false;
  }
})();

/** Kill switch for the stable host element: `localStorage["vst:legacyPanePortal"] = "1"` + reload portals straight
 *  into the outlet again (a pane then remounts whenever its outlet changes). Read once at module load. */
const LEGACY_PANE_PORTAL: boolean = (() => {
  try {
    return globalThis.localStorage?.getItem("vst:legacyPanePortal") === "1";
  } catch {
    return false;
  }
})();

/** Which panes ask for focus (`lib/focusPane`) when they come back on screen. */
export type RefocusOnShow = boolean | ((key: PaneKey) => boolean);

interface PaneHostLayerProps {
  /**
   * Every pane that is ELIGIBLE to be mounted right now (the active worktree's
   * sessions + tools, or a detached workspace doc's tiles). Panes are mounted
   * lazily out of this candidate set — see `useLazyMountedPaneKeys`.
   */
  paneKeys: PaneKey[];
  /** Supplies the actual <AgentPaneSlot>/<TerminalPane>/<ToolPanel> element for a key. */
  renderPane: (key: PaneKey) => ReactNode;
  /**
   * Send `focusPane(key)` when an already-mounted pane is shown again (M11). The FIRST show is not signalled: the
   * pane's own `focusOnMount` covers it. Default false.
   */
  refocusOnShow?: RefocusOnShow;
}

/**
 * Keeps every live pane (agent chat, terminal, tools) PERMANENTLY mounted at
 * a single, stable position in the React tree — this component's own render
 * — for the pane's entire session lifetime. Per the repo's hard invariant
 * (see docs/agent-guide/workspace-layout.md): unmounting a live pane sends `session:close` to the
 * daemon and kills the underlying PTY/stream, so panes must never be
 * removed from the tree just because a layout transition (classic <->
 * workspace tiling, tab switches, etc.) changes where they're displayed.
 *
 * Each pane portals into its OWN host element, which never changes, and that
 * element is moved in the DOM into whichever `<PaneOutlet>` currently claims
 * the pane's key (or an offscreen holder when none does). The portal container
 * must stay the same node: React re-creates a portal's children when it changes,
 * so portaling into the outlet itself remounted the pane on every tab switch.
 *
 * Panes are mounted LAZILY out of the candidate `paneKeys`: a pane mounts the
 * first time something makes it visible (a `<PaneOutlet>` claims its key) and
 * then stays mounted, rather than every candidate mounting up front on a
 * worktree switch. This does not weaken the invariant above — mounting is still
 * sticky and still never driven by layout transitions; it only defers the
 * FIRST mount. See `useLazyMountedPaneKeys`, and `EAGER_PANE_MOUNT` for the
 * kill switch.
 *
 * `PaneHostLayer` itself is layout-mode-agnostic: it doesn't know or care
 * whether classic or workspace-tiled layout is active. Callers (e.g.
 * Layout.tsx) mount it unconditionally as a sibling and simply feed it
 * whichever `paneKeys` should be alive right now.
 */
/**
 * Narrows the candidate `paneKeys` down to the ones that should actually be
 * mounted: the union of
 *
 *  (a) every candidate currently claimed by a live `<PaneOutlet>` — i.e. every
 *      pane visible right now (classic mode's active tab, canvas mode's N
 *      tiles, the detached workspace view's tiles), and
 *  (b) every candidate that has been mounted before (sticky).
 *
 * Laziness is additive, never eviction: once a pane is mounted it stays mounted
 * for as long as it remains a candidate, exactly as before — tabbing away and
 * back must not re-fire `session:open`/`chat:open` (and must not tear down the
 * live PTY stream, per the invariant documented on `PaneHostLayer`).
 *
 * The sticky set is pruned to the current candidate set so a worktree switch
 * (which drops the old worktree's keys from `paneKeys`, unmounting its panes as
 * it always has) doesn't resurrect them on a later switch back.
 *
 * Trade-off, stated explicitly so it isn't later filed as a regression: the
 * first-ever visit to a previously-unvisited tab now pays a full attach + tmux
 * replay, where eager mounting had already paid it at worktree-switch time. It
 * is the same cold-open cost, moved from "switch worktree" to "click the tab",
 * in exchange for not firing N+M concurrent opens on every worktree switch.
 */
function useLazyMountedPaneKeys(paneKeys: PaneKey[]): PaneKey[] {
  const claimedKeys = useClaimedPaneKeys();
  // A chat still sliding in on the map: the hidden Tabs view may claim it (its route), but must not build it yet.
  const waitingAgent = useWaitingAgent();
  const stickyRef = useRef<Set<string>>(new Set());

  const lazyKeys = useMemo(() => {
    const claimed = new Set(claimedKeys);
    const sticky = stickyRef.current;
    const candidates = new Set<string>(paneKeys);
    for (const key of sticky) {
      if (!candidates.has(key)) sticky.delete(key);
    }
    const next = paneKeys.filter((key) => sticky.has(key) || (claimed.has(key) && key !== `agent:${waitingAgent}`));
    for (const key of next) sticky.add(key);
    return next;
  }, [paneKeys, claimedKeys, waitingAgent]);

  return EAGER_PANE_MOUNT ? paneKeys : lazyKeys;
}

export function PaneHostLayer({ paneKeys, renderPane, refocusOnShow = false }: PaneHostLayerProps) {
  const mountedKeys = useLazyMountedPaneKeys(paneKeys);
  const Slot = LEGACY_PANE_PORTAL ? LegacyPaneHostSlot : PaneHostSlot;
  return (
    <>
      {[...mountedKeys].sort().map((key) => (
        <Slot key={key} paneKey={key} refocusOnShow={refocusOnShow}>
          {renderPane(key)}
        </Slot>
      ))}
    </>
  );
}

interface PaneHostSlotProps {
  paneKey: PaneKey;
  refocusOnShow: RefocusOnShow;
  children: ReactNode;
}

function PaneHostSlot({ paneKey, refocusOnShow, children }: PaneHostSlotProps) {
  const { getOutlet, subscribe } = usePaneOutletSource();
  const holderRef = useRef<HTMLDivElement | null>(null);
  const [host] = useState(() => createPaneHost(paneKey));
  const refocusRef = useRef(refocusOnShow);
  useLayoutEffect(() => {
    refocusRef.current = refocusOnShow;
  }, [refocusOnShow]);

  // A layout effect, so the host is connected before the pane's own passive mount effects run (xterm needs that).
  // Later moves happen synchronously inside the outlet's ref callback: React detaches refs BEFORE it removes a node,
  // so the host leaves a closing outlet while still connected and nothing in it is torn down.
  useLayoutEffect(() => {
    const holder = holderRef.current;
    if (!holder) return undefined;
    let alive = true;
    /** The outlet the last commit settled on, and whether the pane was ever on screen. */
    let settled: HTMLElement | null = null;
    let shown = false;
    let checkQueued = false;

    const checkShown = () => {
      checkQueued = false;
      if (!alive) return;
      const now = getOutlet(paneKey);
      const reshown = now !== null && now !== settled && shown;
      settled = now;
      if (now) shown = true;
      const refocus = refocusRef.current;
      if (reshown && (typeof refocus === "function" ? refocus(paneKey) : refocus)) focusPane(paneKey);
    };
    const place = () => {
      host.moveTo(getOutlet(paneKey), holder);
      // One commit can release and claim outlets several times: decide once, after it.
      if (!checkQueued) {
        checkQueued = true;
        queueMicrotask(checkShown);
      }
    };

    place();
    const unsubscribe = subscribe(paneKey, place);
    return () => {
      alive = false;
      unsubscribe();
      host.detach();
    };
  }, [host, paneKey, getOutlet, subscribe]);

  return (
    <>
      <div className="pane-holder--offscreen" ref={holderRef} />
      {createPortal(children, host.el)}
    </>
  );
}

interface PaneHost {
  el: HTMLElement;
  /** Move into `outlet`, or into the hidden `holder` when there is none. */
  moveTo: (outlet: HTMLElement | null, holder: HTMLElement) => void;
  detach: () => void;
}

/** `Element.moveBefore` keeps focus and iframes across a move; not in every browser (nor in TypeScript's DOM lib). */
type MovableParent = HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };

/** The element one pane lives in for its whole life, plus what a plain DOM move would lose (scroll, focus). */
function createPaneHost(paneKey: PaneKey): PaneHost {
  const el = document.createElement("div");
  el.dataset.paneHost = "";
  el.dataset.paneKey = paneKey;
  // Same box as `PaneOutlet` (see there for why it must be a flex column).
  Object.assign(el.style, {
    width: "100%",
    height: "100%",
    flex: "1",
    minWidth: "0",
    minHeight: "0",
    display: "flex",
    flexDirection: "column",
  });

  // `scroll` does not bubble but is seen in the capture phase: remembers which descendants have an offset to restore.
  const scrolled = new Set<Element>();
  el.addEventListener("scroll", (e) => e.target instanceof Element && scrolled.add(e.target), {
    capture: true,
    passive: true,
  });
  let offsets = new Map<Element, { top: number; left: number }>();

  // Last size on screen. The holder keeps it, so a hidden pane is not laid out at 0px: that would refit the terminal
  // (and resize its PTY) and make the chat re-measure on every tab switch.
  let size: { w: number; h: number } | null = null;
  let onScreen = false;
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (onScreen && el.offsetWidth > 0 && el.offsetHeight > 0) size = { w: el.offsetWidth, h: el.offsetHeight };
    }).observe(el);
  }

  /** Focused element taken along by the current commit's moves. */
  let focused: HTMLElement | null = null;

  const hasLayout = () => el.isConnected && el.offsetWidth > 0;

  function moveTo(outlet: HTMLElement | null, holder: HTMLElement) {
    const target: MovableParent = outlet ?? holder;
    if (el.parentElement === target) return;

    const active = document.activeElement;
    if (active instanceof HTMLElement && el.contains(active)) {
      focused = active;
      // Only for a move within this commit. A pane shown again later gets the `focusPane` signal instead.
      queueMicrotask(() => (focused = null));
    }

    if (hasLayout()) {
      offsets = new Map();
      for (const node of scrolled) {
        if (el.contains(node)) offsets.set(node, { top: node.scrollTop, left: node.scrollLeft });
        else scrolled.delete(node);
      }
    }
    if (!outlet) parkHolder(holder, size);
    if (el.isConnected && target.isConnected && typeof target.moveBefore === "function") target.moveBefore(el, null);
    else target.appendChild(el);
    // Also after `moveBefore`: Chromium drops the offsets when one commit moves the element twice (outlet to outlet).
    if (hasLayout()) {
      for (const [node, at] of offsets) {
        if (node.scrollTop !== at.top) node.scrollTop = at.top;
        if (node.scrollLeft !== at.left) node.scrollLeft = at.left;
      }
    }
    onScreen = outlet !== null;
    if (outlet && focused && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }

  return {
    el,
    moveTo,
    detach: () => {
      onScreen = false;
      el.remove();
    },
  };
}

/** Hide the holder's pane at its last on-screen size; with no size yet the class's `display: none` stands. */
function parkHolder(holder: HTMLElement, size: { w: number; h: number } | null) {
  if (!size) return;
  Object.assign(holder.style, {
    display: "block",
    position: "fixed",
    top: "0",
    left: "-99999px",
    width: `${size.w}px`,
    height: `${size.h}px`,
    visibility: "hidden",
    pointerEvents: "none",
    contain: "strict",
  });
}

/** Pre-host behaviour (kill switch): the portal container is the outlet, so moving the pane remounts it. */
function LegacyPaneHostSlot({ paneKey, children }: PaneHostSlotProps) {
  const outlet = usePaneOutletElement(paneKey);
  const [holder, setHolder] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div className="pane-holder--offscreen" ref={setHolder} />
      {holder && createPortal(children, outlet ?? holder)}
    </>
  );
}
