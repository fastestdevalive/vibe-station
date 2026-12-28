/**
 * The desktop view of one base: nested splits, each a tab strip and the body of its active tab. Agent, terminal and
 * tools panes are NOT rendered here: they live in the route's one `PaneHostLayer` and show through `PaneOutlet`s, so
 * nothing this component does (switching, splitting, folding, fullscreen) remounts a pane.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDroppable } from "@dnd-kit/core";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { TerminateAgentDialog } from "@/components/agent/TerminateAgentDialog";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { DeviceTabBody } from "@/components/devices/DeviceTabBody";
import { openCompareMenu } from "@/components/devices/groupActions";
import { comparesDevices, useDeviceDrops } from "@/components/devices/useDeviceDrops";
import { tabWithDevice } from "@/lib/devices/group";
import { BaseDashboard } from "@/components/dashboard/BaseDashboard";
import { ConfirmDialog } from "@/components/dialogs/ConfirmDialog";
import { dndData, useDragState, useDropZone } from "@/components/dnd/AppDndProvider";
import { registerDropHandler, type DragSource, type DropTarget } from "@/components/dnd/types";
import { BrowserTabLayer, type PageTabPlacement } from "@/components/browser/BrowserTabLayer";
import { isReportTab } from "@/components/browser/reportTab";
import { showForAgent, useBrowserOpener } from "@/components/browser/useBrowserOpener";
import { DraftComposer } from "@/components/draft/DraftComposer";
import { LocalDraftComposer } from "@/components/draft/LocalDraftComposer";
import { clearDraftText, mayHaveDraftText, vibeDraftScope } from "@/components/draftsync";
import { usePromotionHold } from "@/components/draft/promotionTransition";
import { AddToSpaceMenu } from "@/components/spaces/AddToSpaceMenu";
import { SpaceDashboard } from "@/components/spaces/SpaceDashboard";
import { VibeHome } from "@/components/vibes/VibePage";
import { useEventTargets, usePortalRoot, useViewportWidth } from "@/context/DemoEnv";
import { agentPinAction, liveSubagents } from "@/hooks/useAgentActions";
import { useNewVibeChatRequest } from "@/hooks/useNewVibeChatRequest";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { onPageFrameFocus } from "@/lib/frameFocus";
import { openAppDialog } from "@/lib/appDialogs";
import { openNewSubagent } from "@/lib/baseRoutes";
import {
  addTab,
  agentTab,
  baseKey,
  closeTab,
  contentPlacement,
  evenSplit,
  groupOfTab,
  groupOrder,
  hiddenTabs,
  hideTab,
  isBrowserTab,
  isDeviceTab,
  isSessionTab,
  isVibeDraftTab,
  moveTab,
  newGroupId,
  newTabPage,
  pinTab,
  replaceTab,
  setBrowserUrl,
  savedBrowserUrl,
  setSplitSizes,
  splitGroup,
  terminalGroupId,
  terminalTab,
  unhideTab,
  vibeDraftTab,
  visibleTabs,
  type BaseLayoutV1,
  type BaseRef,
  type CheckoutRef,
  type SessionTab,
  type TabDescriptor,
  type VibeDraftTab,
} from "@/lib/baseLayout";
import { registerCommand } from "@/lib/commands";
import { canSplit, fitTree, storedSizes } from "@/lib/fitTree";
import { registerContentOpener } from "@/lib/openContent";
import { createTabDraft, openNewAgentDraft, opensFullScreen } from "@/lib/projectDraft";
import { sessionDir } from "@/lib/sessionDir";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { canRemoveMember, ruleCovers } from "@/lib/spaceMembership";
import { collectTileIds, randomToken, type LayoutNode, type Side } from "@/lib/tiling";
import { showToast } from "@/lib/toast";
import {
  activeTabOf,
  focusedGroupId,
  getBaseView,
  getBaseWindow,
  revealTerminal,
  useBaseLayoutStore,
  useBaseView,
  useBaseWindow,
} from "@/store/baseLayoutStore";
import { useBrowserLayerStore } from "@/store/browserLayerStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import type { BaseBridge } from "./useBaseBridge";
import { GroupTabsStrip, tabName, type MenuItem, type StripTab } from "./GroupTabsStrip";
import { NewTabPage } from "./NewTabPage";
import { PaneOutlet } from "./paneOutlets";
import type { PaneKey } from "./PaneHostLayer";
import { SplitTree } from "./SplitTree";
import { TabContent } from "./TabContent";
import { SplitTabContext } from "@/lib/splitTabContext";
import { TerminateTerminalDialog } from "./TerminateTerminalDialog";

const CONTENT_KINDS = new Set(["file", "diff", "commit", "artifact", "device", "new-tab"]);
const ONLY_TAB = "This is the only tab in its split. Drag it into another split instead.";
const NO_ROOM = "No room for another split at this window size.";

const store = () => useBaseLayoutStore.getState();
const sessionsNow = () => useServerStore.getState().sessions;
const sessionById = (id: string) => sessionsNow().find((s) => s.id === id);

/** Every pane a base may show: all its agents and terminals (hidden ones too) and the tools pane. */
export function basePaneKeys(
  view: BaseLayoutV1,
  sessions: Session[],
  toolsCtx: string | null,
  peek: BaseBridge["peek"],
): PaneKey[] {
  const keys = new Set<PaneKey>();
  for (const tab of Object.values(view.tabs)) {
    if (!isSessionTab(tab)) continue;
    const s = sessions.find((x) => x.id === tab.sessionId);
    // A draft shows its composer, not a pane.
    if (!s || (tab.kind === "agent" && s.state === "drafting")) continue;
    keys.add(`${tab.kind}:${tab.sessionId}`);
  }
  if (peek) keys.add(`agent:${peek.id}`);
  if (toolsCtx) keys.add(`tools:${toolsCtx}`);
  return [...keys];
}

/** The group whose strip sits at the window's top-right corner. */
function topRightGroup(node: LayoutNode): string {
  if (node.type === "leaf") return node.tileId;
  return topRightGroup(node.children[node.axis === "row" ? node.children.length - 1 : 0]!);
}

interface BaseWorkspaceProps {
  api: ApiInstance;
  base: BaseRef;
  peek: BaseBridge["peek"];
  onAgentCreated: (result: { worktreeId?: string; sessionId?: string }) => void;
}

export function BaseWorkspace({ api, base, peek, onAgentCreated }: BaseWorkspaceProps) {
  const view = useBaseView(base);
  const win = useBaseWindow(base);
  const dragging = useDragState((s) => s.source !== null);
  const sessions = useServerStore((s) => s.sessions);
  const spaces = useSpacesStore((s) => s.spaces);
  const vibes = useVibesStore((s) => s.vibes);
  const artifacts = useArtifactsStore((s) => s.byScope);
  const baseId = baseKey(base);
  const space = base.kind === "space" ? spaces.find((s) => s.id === base.id) : undefined;
  const vibe = base.kind === "vibe" ? vibes.find((v) => v.id === base.id) : undefined;

  const boxRef = useRef<HTMLDivElement>(null);
  const size = useRef({ w: 0, h: 0 });
  const [measured, setMeasured] = useState({ w: 0, h: 0 });
  const ready = view !== null;
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const read = () => {
      size.current = { w: el.clientWidth, h: el.clientHeight };
      setMeasured((m) => (m.w === el.clientWidth && m.h === el.clientHeight ? m : size.current));
    };
    const observer = new ResizeObserver(read);
    observer.observe(el);
    read();
    return () => observer.disconnect();
  }, [ready]);

  /** A draft tab whose "×" waits on "Discard draft?": a server draft agent or a Vibe draft with text. */
  const [confirmDiscard, setConfirmDiscard] = useState<SessionTab | VibeDraftTab | null>(null);
  const [terminateAgent, setTerminateAgent] = useState<string | null>(null);
  const [terminateTerminal, setTerminateTerminal] = useState<string | null>(null);
  const [addToSpaceAt, setAddToSpaceAt] = useState<{ sessionId: string; x: number; y: number } | null>(null);
  const creatingTerminal = useRef(false);
  const creatingDraft = useRef(false);

  const place = useCallback((s: Session): string | null => {
    const server = useServerStore.getState();
    const wt = s.worktreeId ? server.worktrees.find((w) => w.id === s.worktreeId) : undefined;
    return wt?.branch ?? server.projects.find((p) => p.id === s.projectId)?.name ?? null;
  }, []);

  const activate = useCallback((tabId: string) => store().activateTab(base, tabId), [base]);

  const closeVibeDraft = useCallback(
    (tab: VibeDraftTab) => {
      clearDraftText(api, vibeDraftScope(tab.vibeId, tab.draftId));
      store().applyOp(base, closeTab(tab.id));
    },
    [api, base],
  );

  /** Hide an agent or terminal (it keeps running); close anything else. */
  const dismiss = useCallback(
    (tab: TabDescriptor) => {
      if (isVibeDraftTab(tab)) {
        if (mayHaveDraftText(api, vibeDraftScope(tab.vibeId, tab.draftId))) setConfirmDiscard(tab);
        else closeVibeDraft(tab);
        return;
      }
      if (!isSessionTab(tab)) {
        store().applyOp(base, closeTab(tab.id));
        return;
      }
      if (sessionById(tab.sessionId)?.state === "drafting") {
        setConfirmDiscard(tab);
        return;
      }
      const before = getBaseView(base);
      const group = before && groupOfTab(before, tab.id);
      const name = tabName(tab, sessionsNow());
      store().applyOp(base, hideTab(tab.id));
      const closed = !!group && !getBaseView(base)?.groups[group];
      showToast(`${name} is hidden and still running. It is in +N${closed ? ", and its empty split closed" : ""}.`);
    },
    [api, base, closeVibeDraft],
  );

  const split = useCallback(
    (tab: TabDescriptor, targetGroup: string, side: Side) => {
      const current = getBaseView(base);
      if (!current) return;
      if (tab.kind === "dashboard") {
        showToast("The Dashboard stays where it is.");
        return;
      }
      const from = groupOfTab(current, tab.id);
      if (from === targetGroup && visibleTabs(current, targetGroup).length <= 1) {
        showToast(ONLY_TAB);
        return;
      }
      if (!canSplit(current.root, targetGroup, side, size.current.w, size.current.h)) {
        showToast(NO_ROOM);
        return;
      }
      const id = newGroupId();
      store().applyOp(base, splitGroup(targetGroup, side, tab, id));
      store().focusGroup(base, id);
      store().activateTab(base, tab.id);
    },
    [base],
  );

  const openVibeDraft = useCallback(
    (groupId?: string) => {
      if (base.kind !== "vibe") return;
      const current = getBaseView(base);
      if (!current) return;
      const targetGroup = groupId ?? focusedGroupId(current, getBaseWindow(base));
      const tab = vibeDraftTab(base.id, randomToken());
      store().applyOp(base, addTab(tab, { groupId: targetGroup }));
      store().activateTab(base, tab.id);
    },
    [base],
  );

  useNewVibeChatRequest(base.kind === "vibe" && view !== null, openVibeDraft);

  /** "+" on a split: a composer for a project, worktree, folder or Vibe; the New tab page for a space. */
  const addNewTab = useCallback(
    (groupId: string) => {
      if (base.kind === "vibe") {
        openVibeDraft(groupId);
        return;
      }
      // A project's root leaves the split for the full screen.
      if (opensFullScreen(base)) {
        if (creatingDraft.current) return;
        creatingDraft.current = true;
        void openNewAgentDraft(api, { base }).finally(() => {
          creatingDraft.current = false;
        });
        return;
      }
      if (base.kind === "project" || base.kind === "worktree") {
        if (creatingDraft.current) return;
        creatingDraft.current = true;
        void createTabDraft(api, { ...base, kind: base.kind })
          .then((s) => {
            const tab = agentTab(s.id);
            // The draft may already be in the layout (derived from the session list): move it to the clicked split.
            store().applyOp(base, addTab(tab, { groupId }));
            store().applyOp(base, moveTab(tab.id, groupId));
            store().activateTab(base, tab.id);
          })
          .catch(() => showToast("Couldn't open a new agent."))
          .finally(() => {
            creatingDraft.current = false;
          });
        return;
      }
      const current = getBaseView(base);
      if (!current) return;
      const existing = Object.values(current.tabs).find((t) => t.kind === "new-tab");
      const tab = existing ?? newTabPage();
      store().applyOp(base, existing ? moveTab(tab.id, groupId) : addTab(tab, { groupId }));
      store().activateTab(base, tab.id);
    },
    [api, base, openVibeDraft],
  );

  const newAgent = useCallback(() => {
    if (base.kind === "vibe") {
      openVibeDraft();
      return;
    }
    void openNewAgentDraft(api, {
      base,
      ...(base.kind === "space" ? { spaceId: base.id } : {}),
    });
  }, [api, base, openVibeDraft]);

  // Files, diffs, commits and artifacts opened from anywhere land in the splits.
  useEffect(
    () =>
      registerContentOpener({
        openContent: (tab, { pin, quiet, agent, split: toRight }) => {
          const current = getBaseView(base);
          if (!current) return;
          let next = tab;
          if (pin && "preview" in next) {
            const { preview: _preview, ...rest } = next as TabDescriptor & { preview?: true };
            next = rest as TabDescriptor;
          } else if (!pin && (tab.kind === "file" || tab.kind === "diff" || tab.kind === "commit")) {
            next = { ...tab, preview: true } as TabDescriptor;
          }
          const show = () => {
            if (quiet) return;
            if (!agent) {
              store().activateTab(base, tab.id);
              return;
            }
            showForAgent(base, tab.id);
          };
          if (toRight && !(isDeviceTab(tab) && tabWithDevice(current, tab.deviceIds[0]!))) {
            const group = focusedGroupId(current, getBaseWindow(base));
            if (canSplit(current.root, group, "right", size.current.w, size.current.h)) {
              const id = newGroupId();
              store().applyOp(base, splitGroup(group, "right", next, id));
              store().focusGroup(base, id);
              store().activateTab(base, tab.id);
              return;
            }
            showToast(NO_ROOM);
          }
          // A device that is already in a group is shown there.
          const grouped = isDeviceTab(tab) ? tabWithDevice(current, tab.deviceIds[0]!) : undefined;
          if (grouped && grouped.id !== tab.id) {
            if (!quiet) store().activateTab(base, grouped.id);
            return;
          }
          if (current.tabs[tab.id]) {
            store().applyOp(base, addTab(next));
            show();
            return;
          }
          const to = contentPlacement(current, focusedGroupId(current, getBaseWindow(base)));
          if (to.split && canSplit(current.root, to.groupId, "right", size.current.w, size.current.h)) {
            const id = newGroupId();
            const split = splitGroup(to.groupId, "right", next, id);
            // Every window on this base gets a quiet open: the replay must not move a tab another one already added.
            store().applyOp(base, quiet ? (l) => (l.tabs[tab.id] ? l : split(l)) : split);
            if (!quiet && !agent) store().focusGroup(base, id);
          } else store().applyOp(base, addTab(next, { groupId: to.groupId }));
          show();
        },
        focusedContentTab: () => {
          const current = getBaseView(base);
          if (!current) return null;
          const win = getBaseWindow(base);
          const tab = activeTabOf(current, win, focusedGroupId(current, win));
          return tab && CONTENT_KINDS.has(tab.kind) && tab.kind !== "new-tab" ? tab : null;
        },
      }),
    [base],
  );

  useBrowserOpener(base, size);

  /** A new shell in this project, worktree or folder; a space asks where first (its dialog). */
  const createShell = useCallback(async (): Promise<string | null> => {
    if (base.kind === "space" || base.kind === "vibe" || creatingTerminal.current) return null;
    creatingTerminal.current = true;
    try {
      const dir = base.dir ? { dir: base.dir } : {};
      // The daemon may not serve a next name; it then names the terminal itself.
      let name: string | undefined;
      if (base.kind === "worktree") {
        try {
          name = await api.nextTerminalName(base.id);
        } catch {
          name = undefined;
        }
      }
      const created =
        base.kind === "worktree"
          ? await api.createSession({
              worktreeId: base.id,
              modeId: null,
              type: "terminal",
              name,
              useTmux: true,
              ...dir,
            })
          : await api.createDirectSession({
              target: "direct",
              projectId: base.id,
              type: "terminal",
              useTmux: true,
              ...dir,
            });
      useServerStore.getState().applySessionCreated(created);
      revealTerminal(base, created.id);
      return created.id;
    } catch {
      showToast("Couldn't start a terminal.");
      return null;
    } finally {
      creatingTerminal.current = false;
    }
  }, [api, base]);

  const toggleTerminal = useCallback(async () => {
    const current = getBaseView(base);
    if (!current) return;
    const win = getBaseWindow(base);
    const group = terminalGroupId(current);
    const shown = group ? visibleTabs(current, group).filter((t) => t.kind === "terminal") : [];
    if (shown.length > 0) {
      const focused = focusedGroupId(current, win) === group && activeTabOf(current, win, group!)?.kind === "terminal";
      if (focused) for (const t of shown) store().applyOp(base, hideTab(t.id));
      else activate((shown.find((t) => t.id === win.active[group!]) ?? shown[shown.length - 1]!).id);
      return;
    }
    const hidden = groupOrder(current)
      .flatMap((g) => hiddenTabs(current, g))
      .filter((t) => t.kind === "terminal");
    const last = hidden[hidden.length - 1];
    if (last) {
      store().applyOp(base, unhideTab(last.id));
      activate(last.id);
      return;
    }
    if (base.kind === "space") {
      openAppDialog({ kind: "space-terminal", spaceId: base.id });
      return;
    }
    const id = await createShell();
    if (id) useWorkspaceStore.getState().setActiveTerminalSession(id);
  }, [base, activate, createShell]);

  useEffect(() => {
    const splitFocused = (side: Side) => () => {
      const current = getBaseView(base);
      if (!current) return;
      const win = getBaseWindow(base);
      const group = focusedGroupId(current, win);
      const tab = activeTabOf(current, win, group);
      if (tab) split(tab, group, side);
    };
    const off = [
      registerCommand("splitRight", { run: splitFocused("right") }),
      registerCommand("splitDown", { run: splitFocused("bottom") }),
      registerCommand("toggleTerminal", { run: () => void toggleTerminal() }),
    ];
    return () => off.forEach((f) => f());
  }, [base, split, toggleTerminal]);

  const boxSize = useCallback(() => size.current, []);
  useDeviceDrops(base, boxSize);

  // Tab drags: onto a strip (reorder / move) or onto a split's body (move there, or a new split at that edge).
  useEffect(() => {
    const mine = (source: DragSource, target: DropTarget) =>
      source.kind === "tab" &&
      (target.kind === "strip" || target.kind === "pane") &&
      baseKey(source.base) === baseKey(base) &&
      baseKey(target.base) === baseKey(base) &&
      !comparesDevices(base, source, target);
    const fits = (source: DragSource, target: DropTarget) => {
      const current = getBaseView(base);
      if (!current || source.kind !== "tab") return false;
      if (target.kind !== "pane" || target.side === "center") return true;
      if (source.groupId === target.groupId && visibleTabs(current, target.groupId).length <= 1) return false;
      return canSplit(current.root, target.groupId, target.side, size.current.w, size.current.h);
    };
    return registerDropHandler(mine, {
      label: (source, target) => {
        if (target.kind !== "pane" || target.side === "center") return "Move here";
        return fits(source, target) ? `Split ${target.side}` : "No room to split";
      },
      canDrop: fits,
      onDrop: (source, target) => {
        const current = getBaseView(base);
        if (!current || source.kind !== "tab") return;
        if (target.kind === "strip") {
          const before = visibleTabs(current, target.groupId)[target.index]?.id ?? null;
          store().applyOp(base, moveTab(source.tab.id, target.groupId, before));
          activate(source.tab.id);
        } else if (target.kind === "pane") {
          if (target.side !== "center") split(source.tab, target.groupId, target.side);
          else if (source.groupId !== target.groupId) {
            store().applyOp(base, moveTab(source.tab.id, target.groupId));
            activate(source.tab.id);
          }
        }
      },
    });
  }, [base, split, activate]);

  /** A new shell in the split it was asked from (it may first land in the terminal split). */
  const newTerminalIn = (groupId: string) =>
    void createShell().then((id) => {
      if (!id) return;
      store().applyOp(base, moveTab(terminalTab(id).id, groupId));
      activate(terminalTab(id).id);
    });

  const menuFor = (tab: TabDescriptor, groupId: string, at: { x: number; y: number }): MenuItem[] => {
    if (!view) return [];
    const terminalItem: MenuItem[] =
      base.kind === "project" || base.kind === "worktree"
        ? [{ label: "New terminal", onSelect: () => newTerminalIn(groupId) }]
        : [];
    if (tab.kind === "dashboard") return [{ label: "The Dashboard stays where it is", caption: true }, ...terminalItem];
    const session = isSessionTab(tab) ? sessions.find((s) => s.id === tab.sessionId) : undefined;
    const items: MenuItem[] = [
      { label: "Split right", hint: "⌥⌘\\", onSelect: () => split(tab, groupId, "right") },
      { label: "Split down", hint: "⇧⌥⌘\\", onSelect: () => split(tab, groupId, "bottom") },
      { label: "Split left", onSelect: () => split(tab, groupId, "left") },
      { label: "Split up", onSelect: () => split(tab, groupId, "top") },
      ...groupOrder(view).flatMap((g, i) =>
        g === groupId
          ? []
          : [
              {
                label: `Move to split ${i + 1}`,
                onSelect: () => {
                  store().applyOp(base, moveTab(tab.id, g));
                  activate(tab.id);
                },
              },
            ],
      ),
      ...terminalItem,
      ...(isDeviceTab(tab)
        ? [
            {
              label: tab.deviceIds.length > 1 ? "Add a device…" : "Compare with…",
              dividerBefore: true,
              onSelect: () => openCompareMenu(base, tab.id, at),
            },
          ]
        : []),
      { label: isSessionTab(tab) ? "Hide" : "Close", dividerBefore: true, onSelect: () => dismiss(tab) },
    ];
    if ("preview" in tab && tab.preview) {
      items.push({ label: "Keep open", onSelect: () => store().applyOp(base, pinTab(tab.id)) });
    }
    if (!session || session.state === "drafting") return items;
    if (tab.kind === "agent") {
      items.push({
        label: "New subagent…",
        dividerBefore: true,
        onSelect: () => openNewSubagent(session.id),
      });
      const pin = agentPinAction(api, session);
      items.push({ label: pin.label, onSelect: pin.run });
    }
    items.push({ label: "Add to space…", onSelect: () => setAddToSpaceAt({ sessionId: session.id, ...at }) });
    if (space) {
      const direct = space.members.find(
        (m) => m.kind === "session" && m.sessionId === session.id && canRemoveMember(m, space.members, session),
      );
      const rule = space.members.find((m) => ruleCovers(m, session));
      if (direct) {
        items.push({
          label: `Remove from ${space.name}`,
          onSelect: () =>
            void api
              .removeSpaceMember(space.id, direct.id)
              .catch(() => showToast("Couldn't remove it from the space.")),
        });
      } else if (rule) {
        const wt = useServerStore.getState().worktrees.find((w) => w.id === rule.baseId);
        const from = rule.kind === "worktree" ? `worktree ${wt ? worktreeLabel(wt) : rule.baseId}` : `folder /${rule.dir ?? ""}`;
        items.push({ label: `Joined with ${from}`, hint: "remove that to remove it", disabled: true });
      }
    }
    items.push(
      tab.kind === "agent"
        ? { label: "Terminate agent…", danger: true, dividerBefore: true, onSelect: () => setTerminateAgent(session.id) }
        : {
            label: "Terminate terminal…",
            danger: true,
            dividerBefore: true,
            onSelect: () => setTerminateTerminal(session.id),
          },
    );
    return items;
  };

  if (!view) return <div className="empty-state">Loading…</div>;

  const focused = focusedGroupId(view, win);
  const fit = fitTree(view.root, measured.w, measured.h, [focused, ...win.mru]);
  const fullscreen = win.fullscreenGroup && view.groups[win.fullscreenGroup] ? win.fullscreenGroup : null;
  const onlyGroup = groupOrder(view)[0]!;
  const corner = fit.root ? topRightGroup(fit.root) : onlyGroup;

  const focusedTab = activeTabOf(view, win, focused);
  const focusedSession = isSessionTab(focusedTab) ? sessions.find((s) => s.id === focusedTab.sessionId) : undefined;
  const checkout: CheckoutRef | null =
    base.kind === "project" || base.kind === "worktree"
      ? { kind: base.kind, id: base.id }
      : focusedSession?.worktreeId
        ? { kind: "worktree", id: focusedSession.worktreeId }
        : focusedSession?.projectId
          ? { kind: "project", id: focusedSession.projectId }
          : null;

  const body = (tab: TabDescriptor | null, groupId: string): ReactNode => {
    if (!tab) return <div className="empty-state">Nothing open here</div>;
    if (tab.kind === "dashboard") {
      if (space) return <SpaceDashboard api={api} spaceId={space.id} />;
      if (base.kind === "vibe") {
        // A missing Vibe is left to `useBaseGuard`.
        return vibe ? <VibeHome api={api} vibe={vibe} onNewChat={() => openVibeDraft(groupId)} /> : null;
      }
      return <BaseDashboard api={api} base={base} />;
    }
    if (isVibeDraftTab(tab)) {
      return (
        <LocalDraftComposer
          key={tab.id}
          api={api}
          target={{ kind: "vibe", vibeId: tab.vibeId, draftId: tab.draftId }}
          onStarted={({ sessionId }) => {
            const next = agentTab(sessionId);
            store().applyOp(base, replaceTab(tab.id, next));
            store().activateTab(base, next.id);
          }}
          onDiscard={() => dismiss(tab)}
        />
      );
    }
    if (tab.kind === "new-tab") {
      const pick = (picked: TabDescriptor) => {
        store().applyOp(base, replaceTab(tab.id, picked));
        store().activateTab(base, picked.id);
      };
      const newTerminal = () => {
        if (base.kind === "space") {
          openAppDialog({ kind: "space-terminal", spaceId: base.id, placeInGroup: groupId });
          return;
        }
        void createShell().then((id) => {
          if (!id) return;
          // The shell may already sit in the terminal split: bring it to where it was asked for.
          store().applyOp(base, moveTab(terminalTab(id).id, groupId, tab.id));
          pick(terminalTab(id));
        });
      };
      return (
        <NewTabPage
          api={api}
          base={base}
          checkout={checkout}
          onPick={pick}
          onNewAgent={newAgent}
          {...(base.kind !== "vibe" ? { onNewTerminal: newTerminal } : {})}
        />
      );
    }
    // Drawn over this split by `BrowserTabLayer`.
    if (tab.kind === "browser" || isReportTab(tab, artifacts)) return null;
    if (isSessionTab(tab)) {
      if (tab.kind === "terminal") return <PaneOutlet paneKey={`terminal:${tab.sessionId}`} />;
      const id = peek && peek.head === tab.sessionId ? peek.id : tab.sessionId;
      return (
        <AgentBody key={id} api={api} base={base} sessionId={id} onAgentCreated={onAgentCreated} />
      );
    }
    // Not keyed by the tab: a device that stays on screen keeps its stream when the tab becomes a group or back.
    if (isDeviceTab(tab)) return <DeviceTabBody api={api} base={base} tab={tab} deviceIds={tab.deviceIds} focused={focused === groupId} />;
    const keepOpen = "preview" in tab && tab.preview ? () => store().applyOp(base, pinTab(tab.id)) : undefined;
    return (
      <SplitTabContext.Provider value={{ focused: focused === groupId, keepOpen }}>
        <TabContent api={api} base={base} tab={tab} />
      </SplitTabContext.Provider>
    );
  };

  const renderGroup = (groupId: string): ReactNode => {
    const members = [groupId, ...(fit.folded[groupId] ?? [])];
    const tabs: StripTab[] = members.flatMap((g) => visibleTabs(view, g).map((tab, index) => ({ tab, groupId: g, index })));
    const hidden = members.flatMap((g) => hiddenTabs(view, g));
    const active = activeTabOf(view, win, groupId);
    const full = fullscreen === groupId;
    return (
      <GroupFrame
        key={groupId}
        groupId={groupId}
        focused={focused === groupId}
        fullscreen={full}
        onFocus={() => store().focusGroup(base, groupId)}
      >
        <GroupTabsStrip
          api={api}
          base={base}
          baseId={baseId}
          groupId={groupId}
          tabs={tabs}
          hidden={hidden}
          activeId={active?.id ?? null}
          focused={focused === groupId}
          reserve={!fullscreen && corner === groupId}
          folded={members.length > 1}
          fullscreen={full}
          {...(space ? { place } : {})}
          onActivate={activate}
          onDismiss={dismiss}
          onUnhide={(tabId) => {
            store().applyOp(base, unhideTab(tabId));
            activate(tabId);
          }}
          onNewTab={() => addNewTab(groupId)}
          onPin={(tabId) => store().applyOp(base, pinTab(tabId))}
          onToggleFullscreen={() => {
            store().focusGroup(base, groupId);
            store().setFullscreenGroup(base, full ? null : groupId);
          }}
          menuFor={menuFor}
        />
        <GroupBody base={base} groupId={groupId}>
          {body(active, groupId)}
        </GroupBody>
      </GroupFrame>
    );
  };

  const pages: PageTabPlacement[] = (fit.root ? collectTileIds(fit.root) : [onlyGroup]).flatMap((groupId) => {
    const active = activeTabOf(view, win, groupId)?.id;
    const full = fullscreen === groupId;
    return [groupId, ...(fit.folded[groupId] ?? [])]
      .flatMap((g) => visibleTabs(view, g))
      .filter((tab) => isBrowserTab(tab) || isReportTab(tab, artifacts))
      .map((tab) => ({ tab, groupId, shown: tab.id === active, focused: focused === groupId, full }));
  });

  const terminating = terminateAgent ? sessions.find((s) => s.id === terminateAgent) : undefined;
  return (
    <div className="base-workspace" ref={boxRef} data-dragging={dragging ? "true" : undefined}>
      {fit.root ? <SplitTree
        root={fit.root}
        renderGroup={renderGroup}
        onResize={(splitId, sizes) => {
          // A narrow window draws fewer splits than are stored: folded ones keep their size.
          const all = storedSizes(view.root, splitId, fit.root, sizes);
          if (all) store().applyOp(base, setSplitSizes(splitId, all));
        }}
        onEven={(splitId) => store().applyOp(base, evenSplit(splitId))}
      /> : renderGroup(onlyGroup)}
      {/* Keyed by base: leaving a base unloads its pages. */}
      <BrowserTabLayer
        key={baseId}
        api={api}
        boxRef={boxRef}
        pages={pages}
        renderReport={(tab) => <TabContent api={api} base={base} tab={tab} />}
        onFocusGroup={(groupId) => store().focusGroup(base, groupId)}
        onUrl={(tab, url) => {
          if (tab.url !== savedBrowserUrl(url)) store().applyOp(base, setBrowserUrl(tab.id, url));
        }}
        onKeepOpen={(tabId) => store().applyOp(base, pinTab(tabId))}
      />
      <ConfirmDialog
        open={confirmDiscard !== null}
        title="Discard draft?"
        message="What you typed in it is lost."
        confirmLabel="Discard draft"
        onCancel={() => setConfirmDiscard(null)}
        onConfirm={() => {
          const tab = confirmDiscard!;
          setConfirmDiscard(null);
          if (isVibeDraftTab(tab)) closeVibeDraft(tab);
          else void api.terminateSession(tab.sessionId).catch(() => showToast("Couldn't discard the draft."));
        }}
      />
      {terminateTerminal !== null ? (
        <TerminateTerminalDialog api={api} sessionId={terminateTerminal} onClose={() => setTerminateTerminal(null)} />
      ) : null}
      {terminating ? (
        <TerminateAgentDialog
          api={api}
          session={terminating}
          subagentCount={liveSubagents(terminating, sessions).length}
          onClose={() => setTerminateAgent(null)}
        />
      ) : null}
      {addToSpaceAt ? (
        <AddToSpacePopover api={api} at={addToSpaceAt} onClose={() => setAddToSpaceAt(null)} />
      ) : null}
    </div>
  );
}

/** One split. Focus follows a pointer press anywhere inside, including in a pane portaled into it (native listener). */
function GroupFrame({
  groupId,
  focused,
  fullscreen,
  onFocus,
  children,
}: {
  groupId: string;
  focused: boolean;
  fullscreen: boolean;
  onFocus: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const press = () => onFocusRef.current();
    el.addEventListener("pointerdown", press, true);
    // A click inside a framed page (a rendered report) never reaches the parent.
    const offFrameFocus = onPageFrameFocus((frame) => {
      if (el.contains(frame)) onFocusRef.current();
    });
    return () => {
      el.removeEventListener("pointerdown", press, true);
      offFrameFocus();
    };
  }, []);
  return (
    <div
      ref={ref}
      className={`base-group${fullscreen ? " pane-viewport-fullscreen" : ""}`}
      data-group={groupId}
      data-focused={focused ? "true" : undefined}
    >
      {children}
    </div>
  );
}

function GroupBody({ base, groupId, children }: { base: BaseRef; groupId: string; children: ReactNode }) {
  const id = `pane:${baseKey(base)}:${groupId}`;
  const drop = useDroppable({ id, data: dndData({ drop: { kind: "pane", base, groupId, side: "center" } }) });
  const zone = useDropZone(id);
  const label = useDragState((s) => (s.overId === id ? s.label : null));
  const { setNodeRef } = drop;
  const bodyRef = useCallback(
    (el: HTMLDivElement | null) => {
      setNodeRef(el);
      useBrowserLayerStore.getState().setBody(groupId, el);
    },
    [setNodeRef, groupId],
  );
  return (
    <div className="base-group__body pane-stack" ref={bodyRef}>
      {children}
      {zone ? (
        <div className="base-drop" data-side={zone}>
          <span>{label}</span>
        </div>
      ) : null}
    </div>
  );
}

/** An agent tab: its live pane, or the composer while it is still a draft. */
function AgentBody({
  api,
  base,
  sessionId,
  onAgentCreated,
}: {
  api: ApiInstance;
  base: BaseRef;
  sessionId: string;
  onAgentCreated: BaseWorkspaceProps["onAgentCreated"];
}) {
  const state = useServerStore((s) => s.sessions.find((x) => x.id === sessionId)?.state);
  // A draft being promoted stays on screen until the promotion transition switches it.
  const held = usePromotionHold(sessionId);
  if (state !== "drafting" && !held) return <PaneOutlet paneKey={`agent:${sessionId}`} />;
  return (
    <DraftComposer
      key={sessionId}
      api={api}
      draftSessionId={sessionId}
      onStarted={(result) => {
        // Promoted in place: the tab is already this session. Only a move elsewhere (checkout or folder) needs the route.
        const started = sessionById(sessionId);
        const inPlace =
          result.sessionId === sessionId &&
          (base.kind === "space" ||
            ((!result.worktreeId || (base.kind === "worktree" && result.worktreeId === base.id)) &&
              (!started || sessionDir(started) === base.dir)));
        if (!inPlace) onAgentCreated(result);
      }}
      onDiscard={async () => {
        try {
          await api.terminateSession(sessionId);
        } catch {
          /* the draft stays */
        }
      }}
    />
  );
}

function AddToSpacePopover({
  api,
  at,
  onClose,
}: {
  api: ApiInstance;
  at: { sessionId: string; x: number; y: number };
  onClose: () => void;
}) {
  const portalRoot = usePortalRoot();
  const { doc } = useEventTargets();
  const width = useViewportWidth();
  const ref = useRef<HTMLDivElement>(null);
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
  }, [doc, onClose]);
  const s = sessionById(at.sessionId);
  return createPortal(
    <div
      ref={ref}
      className="menu-pop base-menu"
      role="dialog"
      aria-label={`Add ${s ? sessionLabel(s) : "agent"} to a space`}
      style={{ position: "fixed", top: at.y + 4, left: Math.max(8, Math.min(at.x, width - 240)) }}
    >
      <AddToSpaceMenu api={api} member={{ kind: "session", sessionId: at.sessionId }} onClose={onClose} />
    </div>,
    portalRoot,
  );
}
