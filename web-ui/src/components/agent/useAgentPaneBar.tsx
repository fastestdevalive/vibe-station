/**
 * What an agent bar takes over from the tab strip of a split that holds only that agent: dragging the agent, its
 * right-click menu, rename, fullscreen, the close button, the room for the actions chip, and moving the window.
 * Without a published split (`agentPanes.ts`) it adds nothing.
 */
import {
  useRef,
  useState,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { EllipsisVertical, EyeOff, Maximize2, Minimize2, X } from "lucide-react";
import type { Session } from "@/api/types";
import { dndData, useDropZone } from "@/components/dnd/AppDndProvider";
import { useAgentPane, useAgentPanes } from "@/components/layout/agentPanes";
import { DISMISS_TITLE, PointMenu, type MenuState } from "@/components/layout/GroupTabsStrip";
import { ActionsHost } from "@/components/layout/TopActionsSlot";
import { openAppDialog } from "@/lib/appDialogs";
import { baseKey } from "@/lib/baseLayout";

type ElementProps = HTMLAttributes<HTMLElement> & { [data: `data-${string}`]: string | undefined };

interface AgentPaneBar {
  barProps: ElementProps & { ref?: (el: HTMLElement | null) => void };
  nameProps: ElementProps;
  controls: ReactNode;
}

const inTauri = () => "__TAURI_INTERNALS__" in window;

/** On the bar itself: not in a menu portaled out of it, and not on one of its controls. */
function onBar(e: ReactMouseEvent<HTMLElement>): boolean {
  const target = e.target as HTMLElement;
  return e.currentTarget.contains(target) && !target.closest("button, a, input, textarea, [role='button']");
}

export function useAgentPaneBar(session: Session, name: string): AgentPaneBar {
  const pane = useAgentPane(session.id);
  const actions = useAgentPanes((s) => s.actions);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useRef(() => setMenu(null)).current;
  const drag = useDraggable({
    id: `agentbar:${pane ? baseKey(pane.base) : ""}:${session.id}`,
    disabled: !pane,
    data: pane
      ? dndData({
          source: { kind: "tab", base: pane.base, groupId: pane.groupId, tab: pane.tab },
        })
      : {},
  });
  // Like the strip it stands in for: a tab dropped on the bar joins this split. Its own drag means the split below it.
  const dropId = `agentbardrop:${pane ? baseKey(pane.base) : ""}:${session.id}`;
  const drop = useDroppable({
    id: dropId,
    disabled: !pane || drag.isDragging,
    data: pane ? dndData({ drop: { kind: "strip", base: pane.base, groupId: pane.groupId, index: 1, bar: true } }) : {},
  });
  const over = useDropZone(dropId) !== null;
  if (!pane || !actions) return { barProps: {}, nameProps: {}, controls: null };

  const movesWindow = pane.atTop || pane.fullscreen;
  // A draft is named by what is typed into it.
  const draft = session.state === "drafting";
  const rename = { label: "Rename…", onSelect: () => openAppDialog({ kind: "rename-session", sessionId: session.id }) };
  return {
    barProps: {
      ref: (el) => {
        drag.setNodeRef(el);
        drop.setNodeRef(el);
      },
      "data-dragging": drag.isDragging ? "true" : undefined,
      "data-drop": over ? "true" : undefined,
      "data-pane-bar": "",
      // Where a press drags the agent, for the cursor and hover (chat.css): in the desktop app the top row moves the window.
      "data-drag": movesWindow && inTauri() ? "name" : "bar",
      "data-quiet": pane.quiet ? "true" : undefined,
      "data-tauri-drag-region": movesWindow ? "deep" : undefined,
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (!onBar(e)) return;
        // In the desktop app the rest of this bar moves the window.
        if (movesWindow && inTauri() && !(e.target as HTMLElement).closest(".agent-bar__me")) return;
        drag.listeners?.onPointerDown?.(e);
      },
      onContextMenu: (e) => {
        if (e.defaultPrevented || !onBar(e)) return;
        e.preventDefault();
        const at = { x: e.clientX, y: e.clientY };
        setMenu({ ...at, label: "Tab actions", items: [...(draft ? [] : [rename]), ...actions.tabMenu(pane, at)] });
      },
      onMouseDown: (e) => {
        if (e.button === 1 && onBar(e)) e.preventDefault();
      },
      onAuxClick: (e) => {
        if (e.button !== 1 || !pane.dismiss || !onBar(e)) return;
        e.preventDefault();
        actions.dismiss(pane);
      },
    },
    nameProps: {
      "data-tauri-drag-region": "false",
      onDoubleClick: draft ? undefined : rename.onSelect,
    },
    controls: (
      <>
        {/* A draft has no agent menu: what a lone split's strip offered (a new tab, discard) is here. */}
        {draft ? (
          <button
            type="button"
            className="agent-bar__ib"
            aria-label="Draft options"
            title="Draft options"
            aria-haspopup="menu"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: r.left, y: r.bottom + 4, label: "Draft options", items: actions.paneItems(pane) });
            }}
          >
            <EllipsisVertical size={14} aria-hidden />
          </button>
        ) : null}
        <button
          type="button"
          className="agent-bar__ib"
          aria-label={pane.fullscreen ? "Exit fullscreen" : "Fullscreen"}
          title={pane.fullscreen ? "Exit fullscreen" : "Fullscreen"}
          aria-pressed={pane.fullscreen}
          onClick={() => actions.toggleFullscreen(pane)}
        >
          {pane.fullscreen ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
        </button>
        {pane.dismiss ? (
          <button
            type="button"
            className="agent-bar__ib"
            aria-label={`${pane.dismiss === "hide" ? "Hide" : "Take out"} ${name}`}
            title={DISMISS_TITLE[pane.dismiss]}
            onClick={() => actions.dismiss(pane)}
          >
            {pane.dismiss === "hide" ? <EyeOff size={14} aria-hidden /> : <X size={14} aria-hidden />}
          </button>
        ) : null}
        <ActionsHost zone="agent" enabled={pane.reserve} />
        {menu ? <PointMenu menu={menu} onClose={closeMenu} /> : null}
      </>
    ),
  };
}
