import type { PrStatus, Session, SessionState } from "@/api/types";
import type { WorktreeRolledUpStatus } from "@/lib/worktreeStatus";

export type MapScope = {
  key: string;
  kind: "project" | "space" | "vibe";
  id: string;
  focus: { worktreeId?: string; dir?: string; direct?: boolean } | null;
};

export interface MapAgent {
  id: string;
  name: string;
  session: Session;
  placeId: string;
  dir: string;
  parentId: string | null;
  status: WorktreeRolledUpStatus;
  needsYou: boolean;
  liveState: SessionState;
  doneMeta?: string;
}

export interface MapPlace {
  id: string;
  kind: "main" | "worktree" | "vibe" | "project" | "done";
  name: string;
  projectId: string;
  baseId: string | null;
  ahead: number;
  behind: number;
  pr: PrStatus | null;
  finished: "merged" | "done" | null;
  terminals: number;
  drafts: number;
  branch?: string;
  gitKnown?: boolean;
  gitError?: string;
}

export interface MapLine {
  projectId: string;
  mainPlaceId: string;
  noGit: boolean;
  places: MapPlace[];
  agents: MapAgent[];
}

export interface MapGroup extends MapPlace {
  agents: MapAgent[];
  /** A Vibe's avatar key. */
  icon?: string;
}

export interface MapScene {
  lines: MapLine[];
  groups: MapGroup[];
  allAgents: MapAgent[];
  finishedCount: number;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Track {
  placeId: string;
  d: string;
  aheadD: string;
  x: number;
  y: number;
  h: number;
  tip: number;
  end: number;
  ticks: number[];
  finished: "merged" | "done" | null;
  baseId: string | null;
}

export interface MainLine {
  projectId: string;
  placeId: string;
  d: string;
  a: number;
  b: number;
  x: number;
  y: number;
  noGit: boolean;
  olderLen: number;
  olderAt: number;
  mergeDot?: { x: number; y: number } | null;
}

export interface Gap {
  key: string;
  placeId: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  m: number;
  half: number;
  x: number;
  y: number;
  count: number;
}

export interface PlaceLabel {
  placeId: string;
  kind: MapPlace["kind"];
  x: number;
  y: number;
  w: number;
  align: "left" | "right" | "center";
  finished: "merged" | "done" | null;
}

export interface Fold {
  key: string;
  placeId: string;
  dir: string;
  ids: string[];
  x: number;
  y: number;
  w: number;
  h: number;
  labelX: number;
  labelY: number;
  labelMaxW: number;
  isOutside?: boolean;
}

export interface GroupBox {
  groupId: string;
  kind: MapPlace["kind"];
  name: string;
  x: number;
  y: number;
  cy: number;
  w: number;
  h: number;
  trackD: string;
  gapD: string;
}

/**
 * What an obstacle stands for, which decides how dear it is to cross:
 * `zoomedName` is a name drawn larger when zoomed out (branch, group, vibe, or a name in a list of agents),
 * `agentName` an agent's name and need-you pill under its tile, the `folder…` kinds a folder's frame and
 * heading, and `gapMark` the count on a branch's gap.
 */
export type ObstacleKind = "zoomedName" | "agentName" | "folderHead" | "folderName" | "folderSide" | "gapMark";

export interface Obstacle {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: ObstacleKind;
}

export interface MapLayout {
  /** `side`: the agent's name is beside its tile, not under it. */
  nodes: Record<string, { x: number; y: number; w: number; h: number; side?: boolean }>;
  tracks: Track[];
  mains: MainLine[];
  gaps: Gap[];
  labels: PlaceLabel[];
  folds: Fold[];
  groups: GroupBox[];
  obstacles: Obstacle[];
  bounds: Record<string, Rect>;
  box: Rect;
  vertical: boolean;
  poses: Record<string, Record<string, number>>;
  tips: Record<string, { x: number; y: number }>;
  addButtons: { placeId: string; name: string; x: number; y: number }[];
  mainLabels: { x: number; y: number; below: boolean; text: string }[];
  directPlates: { x: number; y: number; w: number; h: number }[];
  lineHeaders?: { projectId: string; name: string; agentCount: number; x: number; y: number }[];
  vibeHead?: { placeId: string; name: string; x: number; y: number } | null;
}
