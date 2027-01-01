/**
 * The tab strip of one split of a base (desktop). `TabsStrip` is still the phone's strip. Tabs are draggable through the
 * app's one `AppDndProvider`; × hides an agent or terminal (it keeps running) and closes anything else. Where agents
 * have views it takes an agent out of the one it shares (`dismissKind`).
 */
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import {
  EyeOff,
  FileDiff,
  FileText,
  GitCommitHorizontal,
  Globe,
  Home,
  Maximize2,
  Minimize2,
  Package,
  Plus,
  SquareTerminal,
  X,
} from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { baseName } from "@/components/artifacts/artifactSessions";
import { rowsFor, useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { ensureArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { readDraftText, useDraftTextSelector, vibeDraftScope } from "@/components/draftsync";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { ActionsHost } from "@/components/layout/TopActionsSlot";
import { dndData, useDragState, useDropZone } from "@/components/dnd/AppDndProvider";
import { useDemoEnv, useEventTargets, usePortalRoot, useViewportWidth } from "@/context/DemoEnv";
import { useMenuFocus } from "@/hooks/useMenuFocus";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { PlacedName } from "@/components/shared/PlacedName";
import { listPlaceNow } from "@/hooks/usePlaceLabel";
import { DeviceTabIcon } from "@/components/devices/DeviceIcon";
import { HERE } from "@/lib/tabPlacement";
import { isBrowserTab, isDeviceTab, isSessionTab, isVibeDraftTab, type BaseRef, type TabDescriptor } from "@/lib/baseLayout";
import { browserTitle, currentUrl } from "@/lib/browserNav";
import { deviceTabName, useDevices, useDevicesStore } from "@/store/devicesStore";
import { draftLabel, sessionLabel } from "@/lib/sessionLabel";
import { placeText, type PlaceLabel } from "@/lib/placeLabel";
import { useSessionStatus } from "@/lib/statusBadge";

export interface MenuItem {
  label: string;
  hint?: string;
  caption?: boolean;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  onSelect?: () => void;
}

export interface MenuState {
  x: number;
  y: number;
  label: string;
  items: MenuItem[];
  className?: string;
}

/** A small menu at a point: closes on Escape, an outside click or a pick. */
export function PointMenu({ menu, onClose }: { menu: MenuState; onClose: () => void }) {
  const portalRoot = usePortalRoot();
  const { doc } = useEventTargets();
  const width = useViewportWidth();
  const demoEnv = useDemoEnv();
  const height = demoEnv.viewport?.h ?? window.innerHeight;
  const { ref, onKeyDown } = useMenuFocus();
  // A tab near the bottom (the terminal split): move the menu up so every item stays on screen.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.style.top = `${Math.max(8, Math.min(menu.y + 4, height - el.offsetHeight - 8))}px`;
  }, [menu, height, ref]);
  useEffect(() => {
    const onDown = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    doc.addEventListener("pointerdown", onDown, true);
    doc.addEventListener("keydown", onKey);
    return () => {
      doc.removeEventListener("pointerdown", onDown, true);
      doc.removeEventListener("keydown", onKey);
    };
  }, [doc, onClose, ref]);
  return createPortal(
    <div
      ref={ref}
      onKeyDown={onKeyDown}
      className={`menu-pop base-menu${menu.className ? ` ${menu.className}` : ""}`}
      role="menu"
      aria-label={menu.label}
      style={{ position: "fixed", top: menu.y + 4, left: Math.max(8, Math.min(menu.x, width - 240)), maxHeight: height - 16, overflowY: "auto" }}
    >
      {menu.items.map((item) => (
        <div key={item.label}>
          {item.dividerBefore ? <div className="menu-pop__divider" aria-hidden /> : null}
          {item.caption ? (
            <div className="menu-pop__title">{item.label}</div>
          ) : (
            <button
              type="button"
              role="menuitem"
              className={`menu-pop__item${item.danger ? " menu-pop__item--danger" : ""}`}
              disabled={item.disabled}
              onClick={() => {
                onClose();
                item.onSelect?.();
              }}
            >
              {item.label}
              {item.hint ? <span className="menu-pop__hint">{item.hint}</span> : null}
            </button>
          )}
        </div>
      ))}
    </div>,
    portalRoot,
  );
}

type ArtifactTab = Extract<TabDescriptor, { kind: "artifact"; artifactId: string }>;
const isArtifactTab = (tab: TabDescriptor): tab is ArtifactTab => tab.kind === "artifact" && "artifactId" in tab;

/** The file an artifact tab shows, once its checkout's list is loaded. */
function artifactName(s: ReturnType<typeof useArtifactsStore.getState>, tab: ArtifactTab): string {
  const row = rowsFor(s, tab.checkout.id).find((r) => r.id === tab.artifactId);
  return row ? baseName(row.displayPath) : "Artifact";
}

/** What a tab is called, for its button and for toasts. */
export function tabName(
  tab: TabDescriptor,
  sessions: Session[],
  place?: (s: Session) => string | null,
  /** Needed to title a Vibe draft tab by its text. */
  api?: ApiInstance,
): string {
  if (isSessionTab(tab)) {
    const s = sessions.find((x) => x.id === tab.sessionId);
    if (!s) return tab.kind === "terminal" ? "Terminal" : "Agent";
    if (s.state === "drafting") return s.name?.trim() || draftLabel(s.draftPrompt);
    const lives = place && tab.kind === "agent" ? listPlaceNow(s) : null;
    if (lives) return `${placeText(lives)} / ${sessionLabel(s)}`;
    const where = tab.kind === "terminal" ? place?.(s) : null;
    return where ? `${sessionLabel(s)} · ${where}` : sessionLabel(s);
  }
  if (tab.kind === "dashboard") return "Dashboard";
  if (tab.kind === "new-tab") return "New tab";
  if (isBrowserTab(tab)) {
    // This window's history, else the saved address.
    return browserTitle(currentUrl(useWorkspaceStore.getState().browserByContext[tab.id]) ?? tab.url);
  }
  if (isDeviceTab(tab)) return deviceTabName(tab.deviceIds, useDevicesStore.getState().list);
  if (isVibeDraftTab(tab)) {
    const text = api ? readDraftText(api, vibeDraftScope(tab.vibeId, tab.draftId)) : "";
    return text.trim() ? draftLabel(text) : "New chat";
  }
  if (isArtifactTab(tab)) return artifactName(useArtifactsStore.getState(), tab);
  const t = tab as { path?: string; sha?: string };
  if (t.path) return t.path.split("/").pop() || t.path;
  if (t.sha) return t.sha.slice(0, 7);
  return "Artifact";
}

function SessionIcon({ session, active }: { session: Session; active: boolean }) {
  const { status, pr } = useSessionStatus(session);
  return (
    <StatusBadge status={status} pr={pr} size={14} surface={active ? "tab-active" : "tab"}>
      <SessionHarnessIcon session={session} size={14} />
    </StatusBadge>
  );
}

function TabIcon({ tab, session, active }: { tab: TabDescriptor; session: Session | undefined; active: boolean }) {
  if (tab.kind === "agent" && session) return <SessionIcon session={session} active={active} />;
  if (isDeviceTab(tab)) return <DeviceTabIcon deviceIds={tab.deviceIds} active={active} />;
  const Icon =
    tab.kind === "dashboard"
      ? Home
      : tab.kind === "terminal"
        ? SquareTerminal
        : tab.kind === "diff"
          ? FileDiff
          : tab.kind === "commit"
            ? GitCommitHorizontal
            : tab.kind === "artifact"
              ? Package
              : tab.kind === "browser"
                ? Globe
                : tab.kind === "new-tab" || tab.kind === "vibe-draft"
                ? Plus
                : FileText;
  return <Icon size={13} className="tab__icon" aria-hidden />;
}

export interface StripTab {
  tab: TabDescriptor;
  groupId: string;
  /** Position among its group's visible tabs. */
  index: number;
}

/** What a tab's close button does. */
export type DismissKind = "close" | "discard" | "hide" | "take-out";

const DISMISS_NAME: Record<DismissKind, string> = {
  close: "Close",
  discard: "Discard",
  hide: "Hide",
  "take-out": "Take out",
};
export const DISMISS_TITLE: Record<DismissKind, string> = {
  close: "Close",
  discard: "Discard",
  hide: "Hide (keeps running)",
  "take-out": "Take out of this view (keeps running)",
};

interface GroupTabsStripProps {
  api: ApiInstance;
  base: BaseRef;
  baseId: string;
  groupId: string;
  tabs: StripTab[];
  activeId: string | null;
  focused: boolean;
  /** This strip is the window's top-right one, so it reserves the actions chip's width. */
  reserve: boolean;
  /** Groups folded into this one by a narrow window. */
  folded: boolean;
  fullscreen: boolean;
  place?: (s: Session) => string | null;
  onActivate: (tabId: string) => void;
  onDismiss: (tab: TabDescriptor) => void;
  /** null = this tab cannot be closed: no button. */
  dismissKind: (tab: TabDescriptor) => DismissKind | null;
  onNewTab: () => void;
  onPin: (tabId: string) => void;
  onToggleFullscreen: () => void;
  /** Items of the tab's right-click menu. */
  menuFor: (tab: TabDescriptor, groupId: string, at: { x: number; y: number }) => MenuItem[];
}

interface TabProps {
  base: BaseRef;
  baseId: string;
  entry: StripTab;
  session: Session | undefined;
  /** The whole name, with its place. */
  label: string;
  /** Drawn before the agent's own name. */
  lives: PlaceLabel | null;
  active: boolean;
  dismiss: DismissKind | null;
  renaming: ReactNode;
  onActivate: () => void;
  onDismiss: () => void;
  onDoubleClick: () => void;
  onContextMenu: (e: ReactMouseEvent) => void;
}

function Tab({ base, baseId, entry, session, label, lives, active, dismiss, renaming, ...on }: TabProps) {
  const { tab, groupId, index } = entry;
  const dropId = `tabdrop:${baseId}:${tab.id}`;
  const drag = useDraggable({
    id: `tab:${baseId}:${tab.id}`,
    disabled: tab.kind === "dashboard" || !!renaming,
    data: dndData({
      source: { kind: "tab", base, groupId, tab },
    }),
  });
  const drop = useDroppable({ id: dropId, data: dndData({ drop: { kind: "strip", base, groupId, index } }) });
  const zone = useDropZone(dropId);
  // Over the dragged tab's own spot that tab is marked, not a place to insert it.
  const stays = useDragState((s) => s.label === HERE);
  const draft = session?.state === "drafting";
  return (
    <button
      ref={(el) => {
        drag.setNodeRef(el);
        drop.setNodeRef(el);
      }}
      {...drag.listeners}
      type="button"
      role="tab"
      aria-selected={active}
      data-active={active ? "true" : undefined}
      data-draft={draft ? "true" : undefined}
      data-preview={"preview" in tab && tab.preview ? "true" : undefined}
      data-archived={session?.archivedAt ? "true" : undefined}
      data-agent-tab={tab.kind === "agent" ? tab.sessionId : undefined}
      data-insert={stays ? undefined : zone === String(index) ? "before" : zone === String(index + 1) ? "after" : undefined}
      className={`tab base-tab${drag.isDragging ? " base-tab--dragging" : ""}`}
      title={label}
      onClick={(e) => {
        // The second click of a double-click must not activate again: that asks the pane to take focus,
        // which would close the rename field the double-click opens.
        // While renaming, the field is inside this button: a Space in it must not count as pressing the tab
        // (Safari/WKWebView and older Chrome click the button on Space's keyup), which would take focus and end the rename.
        if (!renaming && e.detail <= 1) on.onActivate();
      }}
      onDoubleClick={on.onDoubleClick}
      onContextMenu={on.onContextMenu}
      onMouseDown={(e) => {
        if (e.button === 1 && dismiss && !renaming) {
          e.preventDefault();
        }
      }}
      onAuxClick={(e) => {
        if (e.button === 1 && dismiss && !renaming) {
          e.preventDefault();
          e.stopPropagation();
          on.onDismiss();
        }
      }}
    >
      <span className="tab__content" data-agent-icon-first>
        <TabIcon tab={tab} session={session} active={active} />
        {renaming ?? (
          <span className="tab__label" data-agent-name>
            {lives && session ? <PlacedName place={lives}>{sessionLabel(session)}</PlacedName> : label}
          </span>
        )}
        {draft ? <span className="draft-chip">Draft</span> : null}
        {session?.archivedAt ? <span className="tab__archived-badge">Archived</span> : null}
      </span>
      {dismiss ? (
        <span
          role="button"
          tabIndex={-1}
          className="tab__close"
          aria-label={`${DISMISS_NAME[dismiss]} ${label}`}
          title={DISMISS_TITLE[dismiss]}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            on.onDismiss();
          }}
        >
          {dismiss === "hide" ? <EyeOff size={11} aria-hidden /> : <X size={11} aria-hidden />}
        </span>
      ) : null}
    </button>
  );
}

export function GroupTabsStrip(props: GroupTabsStripProps) {
  const { api, base, baseId, groupId, tabs, activeId, focused, place } = props;
  // Only the titles of this strip's own draft tabs: typing elsewhere must not re-render it.
  useDraftTextSelector(api, () => JSON.stringify(tabs.map((e) => e.tab).filter(isVibeDraftTab).map((t) => tabName(t, [], undefined, api))));
  const sessions = useServerStore((s) => s.sessions);
  // Re-render when a page tab of this strip moves to another address (its title).
  useWorkspaceStore((s) => tabs.map((e) => currentUrl(s.browserByContext[e.tab.id]) ?? "").join("\n"));
  // An artifact tab is titled by its file, which its checkout's list holds.
  useArtifactsStore((s) => tabs.map((e) => (isArtifactTab(e.tab) ? artifactName(s, e.tab) : "")).join("\n"));
  useEffect(() => {
    for (const { tab } of tabs) {
      if (isArtifactTab(tab)) ensureArtifactScope(api, tab.checkout.kind, tab.checkout.id);
    }
  }, [api, tabs]);
  // Device tabs are named by the device: load the list only when the strip has one, and redraw when it changes.
  useDevices(api, tabs.some((e) => isDeviceTab(e.tab)));
  const scrollRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [rename, setRename] = useState<{ id: string; value: string } | null>(null);
  const closeMenu = useRef(() => setMenu(null)).current;

  const visibleCount = tabs.filter((t) => t.groupId === groupId).length;
  const endId = `stripend:${baseId}:${groupId}`;
  const end = useDroppable({ id: endId, data: dndData({ drop: { kind: "strip", base, groupId, index: visibleCount } }) });
  const overEndZone = useDropZone(endId) !== null;
  const overEnd = useDragState((s) => s.label !== HERE) && overEndZone;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    scrollRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeId]);

  const sessionOf = (tab: TabDescriptor) =>
    isSessionTab(tab) ? sessions.find((s) => s.id === tab.sessionId) : undefined;
  const startRename = (session: Session) => setRename({ id: session.id, value: sessionLabel(session) });

  const openMenu = (entry: StripTab, x: number, y: number) => {
    const session = sessionOf(entry.tab);
    const renameItem: MenuItem[] =
      session && session.state !== "drafting" ? [{ label: "Rename…", onSelect: () => startRename(session) }] : [];
    setMenu({ x, y, label: "Tab actions", items: [...renameItem, ...props.menuFor(entry.tab, entry.groupId, { x, y })] });
  };

  const commitRename = () => {
    if (!rename) return;
    setRename(null);
    // Leaving the field unchanged is not a rename: it must not pin an automatic name.
    const current = sessions.find((s) => s.id === rename.id);
    if (current && rename.value.trim() === sessionLabel(current)) return;
    void api.renameSession(rename.id, rename.value.trim().slice(0, 60)).catch(() => {
      /* the old name stays */
    });
  };

  return (
    <div
      className="tabs-strip base-strip"
      data-focused={focused ? "true" : undefined}
      data-tauri-drag-region="deep"
      ref={end.setNodeRef}
      data-drop={overEnd ? "true" : undefined}
    >
      <div className="tabs-strip__scroll" ref={scrollRef}>
        <div className="base-strip__tabs" role="tablist" aria-label="Tabs">
          {tabs.map((entry) => {
            const session = sessionOf(entry.tab);
            const label = tabName(entry.tab, sessions, place, api);
            return (
              <Tab
                key={entry.tab.id}
                base={base}
                baseId={baseId}
                entry={entry}
                session={session}
                label={label}
                lives={place && session ? listPlaceNow(session) : null}
                active={entry.tab.id === activeId}
                dismiss={props.dismissKind(entry.tab)}
                renaming={
                  session && rename?.id === session.id ? (
                    <input
                      className="tab__rename-input"
                      aria-label="Rename"
                      value={rename.value}
                      autoFocus
                      maxLength={60}
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => e.stopPropagation()}
                      onChange={(e) => setRename({ id: session.id, value: e.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter") commitRename();
                        if (e.key === "Escape") setRename(null);
                      }}
                      onKeyUp={(e) => {
                        if (e.key === " ") e.preventDefault();
                      }}
                    />
                  ) : null
                }
                onActivate={() => props.onActivate(entry.tab.id)}
                onDismiss={() => props.onDismiss(entry.tab)}
                onDoubleClick={() => {
                  if ("preview" in entry.tab && entry.tab.preview) props.onPin(entry.tab.id);
                  else if (session) startRename(session);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMenu(entry, e.clientX, e.clientY);
                }}
              />
            );
          })}
        </div>
        <button type="button" className="tab tab--new" aria-label="New tab" title="New tab" onClick={props.onNewTab}>
          <Plus size={14} aria-hidden />
        </button>
        {props.folded ? <span className="base-strip__folded">Splits folded to fit this window</span> : null}
      </div>
      <div className="tabs-strip__tools">
        <button
          type="button"
          className={`tab tab--icon tool-bar-btn${props.fullscreen ? " tab--fs-active" : ""}`}
          aria-label={props.fullscreen ? "Exit fullscreen" : "Fullscreen"}
          title={props.fullscreen ? "Exit fullscreen" : "Fullscreen"}
          aria-pressed={props.fullscreen}
          onClick={props.onToggleFullscreen}
        >
          {props.fullscreen ? <Minimize2 size={13} aria-hidden /> : <Maximize2 size={13} aria-hidden />}
        </button>
      </div>
      <ActionsHost zone="agent" enabled={props.reserve} />
      {menu ? <PointMenu menu={menu} onClose={closeMenu} /> : null}
    </div>
  );
}
