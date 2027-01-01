/**
 * What the agent bar of a split without a tab strip needs from its split. `BaseWorkspace` publishes it per agent on
 * screen; the bars are drawn in the panes, outside `BaseWorkspace`. No entry (phone, canvas, a split with a strip) = a
 * plain bar. `spots` has every agent drawn in its own project, worktree or folder, with or without a strip.
 */
import { create } from "zustand";
import type { BaseRef, SessionTab } from "@/lib/baseLayout";
import type { MenuItem } from "./GroupTabsStrip";

export interface AgentPane {
  base: BaseRef;
  groupId: string;
  tab: SessionTab;
  /** What the bar's close button does; null = no button (the agent is alone in its view). */
  dismiss: "hide" | "take-out" | "close" | null;
  /** The split is the window's top-right one, under the actions chip. */
  reserve: boolean;
  /** The split reaches the window's top: its bar moves the window. */
  atTop: boolean;
  fullscreen: boolean;
  /** Another split has the focus. */
  quiet: boolean;
  /** Rendered inside MapAgentPane (no drag/drop, uses `zone="map"`). */
  inMap?: boolean;
}

/** How an agent on screen in its own place is drawn. */
export interface AgentSpot {
  /** Other agents of the place are drawn next to it. */
  crowded: boolean;
}

export type AddSide = "tab" | "right" | "bottom";

export interface AgentPaneActions {
  dismiss: (pane: AgentPane) => void;
  toggleFullscreen?: (pane: AgentPane) => void;
  /** The right-click menu of the agent's tab. */
  tabMenu: (pane: AgentPane, at: { x: number; y: number }) => MenuItem[];
  /** Rows for the ⋮ menu. */
  paneItems: (pane: AgentPane) => MenuItem[];
  /** Other agents of the place that can join this view; none in a space. */
  addable: (pane: AgentPane) => { id: string; label: string }[];
  addAgent: (pane: AgentPane, sessionId: string, side: AddSide) => void;
  /** Start a new agent in the place on screen. */
  newAgent: () => void;
  /** Map pane only: leave the map to open this agent in Tabs. */
  openInTabs?: (pane: AgentPane) => void;
}

export interface MapAgentPaneOverride {
  sessionId: string;
  pane: AgentPane;
  actions: AgentPaneActions;
}

interface AgentPanesState {
  /** By id of the session shown. */
  panes: Record<string, AgentPane>;
  spots: Record<string, AgentSpot>;
  actions: AgentPaneActions | null;
  mapOverride: MapAgentPaneOverride | null;
}

export const useAgentPanes = create<AgentPanesState>()(() => ({
  panes: {},
  spots: {},
  actions: null,
  mapOverride: null,
}));

/** `next`, or `now` when they say the same. Entries that did not change keep their identity. */
function kept<T>(now: Record<string, T>, next: Record<string, T>): Record<string, T> {
  const same = (a: T | undefined, b: T) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);
  const out = Object.fromEntries(Object.entries(next).map(([id, v]) => [id, same(now[id], v) ? now[id]! : v]));
  const ids = Object.keys(out);
  return ids.length === Object.keys(now).length && ids.every((id) => now[id] === out[id]) ? now : out;
}

/** Replace what is published. */
export function publishAgentPanes(
  next: Record<string, AgentPane>,
  actions: AgentPaneActions | null,
  nextSpots: Record<string, AgentSpot> = {},
): void {
  const now = useAgentPanes.getState();
  const panes = kept(now.panes, next);
  const spots = kept(now.spots, nextSpots);
  if (panes === now.panes && spots === now.spots && actions === now.actions) return;
  useAgentPanes.setState({ panes, spots, actions });
}

export function publishMapAgentPane(override: MapAgentPaneOverride | null): void {
  const now = useAgentPanes.getState().mapOverride;
  if (now === null && override === null) return;
  if (
    now &&
    override &&
    now.sessionId === override.sessionId &&
    JSON.stringify(now.pane) === JSON.stringify(override.pane)
  ) {
    return;
  }
  useAgentPanes.setState({ mapOverride: override });
}

export const useAgentPane = (sessionId: string | null | undefined): AgentPane | undefined =>
  useAgentPanes((s) => {
    if (!sessionId) return undefined;
    if (s.mapOverride?.sessionId === sessionId) return s.mapOverride.pane;
    return s.panes[sessionId];
  });

export const useAgentPaneActions = (sessionId: string | null | undefined): AgentPaneActions | null =>
  useAgentPanes((s) => {
    if (sessionId && s.mapOverride?.sessionId === sessionId) return s.mapOverride.actions;
    return s.actions;
  });

export const useAgentSpot = (sessionId: string): AgentSpot | undefined => useAgentPanes((s) => s.spots[sessionId]);
