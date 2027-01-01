/** Quick Open's jump targets besides files: agents and Vibe chats, bases, commands. */
import type { ReactNode } from "react";
import {
  Columns2,
  Folder,
  GitBranch,
  Home,
  LayoutGrid,
  PanelLeft,
  PanelRight,
  Plus,
  Rows2,
  Search,
  Settings,
  Sparkles,
  SquareTerminal,
} from "lucide-react";
import type { Session, SessionState } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { VibeAvatar } from "@/components/vibes/VibeAvatar";
import { SpaceIcon } from "@/components/spaces/SpaceIcon";
import { sessionPlace } from "@/components/spaces/spaceData";
import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { openAppDialog } from "@/lib/appDialogs";
import type { BaseRef } from "@/lib/baseLayout";
import { commandState, runCommand, type CommandId } from "@/lib/commands";
import { openAgent, openPlace } from "@/components/map/mapNavigation";
import { listPlace, placeText, type PlaceLabel } from "@/lib/placeLabel";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { isSupersededSession } from "@/lib/sessionVisibility";
import { formatShortcut } from "@/lib/shortcuts";
import { recentOrder } from "@/lib/sidebarTree";
import { spaceSessionIds } from "@/lib/spaceMembership";
import { useSessionStatus } from "@/lib/statusBadge";
import { sessionStatus } from "@/lib/worktreeStatus";
import { useFoldersStore } from "@/store/foldersStore";
import { useSpacesStore } from "@/store/spacesStore";
import { tildePath } from "@/components/vibes/vibeModel";
import { useVibesStore } from "@/store/vibesStore";

export interface QuickItem {
  key: string;
  icon: ReactNode;
  name: string;
  sub?: string;
  /** Drawn before the name. */
  lives?: PlaceLabel | null;
  /** More text a search matches. */
  also?: string;
  /** Right-hand label: a kind ("Agent", "Worktree") or a shortcut. */
  kind?: string;
  run: () => void;
}

function AgentIcon({ session }: { session: Session }) {
  const { status, pr } = useSessionStatus(session);
  return (
    <StatusBadge status={status} pr={pr} size={14} surface="menu">
      <SessionHarnessIcon session={session} size={14} />
    </StatusBadge>
  );
}

function statusOf(s: Session, live: Record<string, SessionState>) {
  return sessionStatus(live[s.id] ?? s.state, s.pendingApprovals, s.stateReason);
}

/** Agents and Vibe chats, needs-you first, then working, then newest. In a space, a member opens inside it. */
export function agentItems(live: Record<string, SessionState>, base: BaseRef | null): QuickItem[] {
  const { sessions, projects, worktrees } = useServerStore.getState();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const space = base?.kind === "space" ? useSpacesStore.getState().spaces.find((x) => x.id === base.id) : undefined;
  const members = new Set(space ? spaceSessionIds(space, sessions) : []);
  const list = sessions.filter(
    (s) =>
      s.type === "agent" &&
      s.state !== "drafting" &&
      (live[s.id] ?? s.state) !== "done" &&
      s.archivedAt == null &&
      !projects.some((p) => p.id === s.projectId && p.hidden) &&
      !(s.worktreeId && worktrees.some((w) => w.id === s.worktreeId && w.hiddenAt)) &&
      !isSupersededSession(s, byId),
  );
  const rank = (s: Session) => {
    const status = statusOf(s, live);
    return status === "waiting_for_human" || status === "needs_approval" ? 0 : status === "working" ? 1 : 2;
  };
  const item = (s: Session): QuickItem => {
    const lives = window.matchMedia?.(MOBILE_QUERY).matches ? null : listPlace(s, sessions, { worktrees, projects });
    const needs = rank(s) === 0 ? " · needs you" : "";
    if (!lives) return { ...plain(s), sub: `${sessionPlace(s)}${needs}` };
    const sub = `${projects.find((p) => p.id === s.projectId)?.name ?? "project"}${needs}`;
    return { ...plain(s), sub, lives, also: `${sessionPlace(s)} ${placeText(lives)} / ${sessionLabel(s)}` };
  };
  const plain = (s: Session) => ({
    key: `agent:${s.id}`,
    icon: <AgentIcon session={s} />,
    name: sessionLabel(s),
    kind: s.vibeId ? "Vibe chat" : "Agent",
    run: () => {
      openAgent(s.id, space && members.has(s.id) ? { inSpace: space.id } : undefined);
    },
  });
  return recentOrder(list, rank, (s) => Date.parse(sessionActivityAt(s) ?? s.createdAt) || 0, []).map(item);
}

/** Projects, worktrees, folders, spaces and Vibes. */
export function baseItems(): QuickItem[] {
  const { projects, worktrees } = useServerStore.getState();
  const shown = new Map(projects.filter((p) => !p.hidden).map((p) => [p.id, p]));
  const trees = worktrees.filter((w) => !w.hiddenAt && shown.has(w.projectId));
  const item = (ref: BaseRef, icon: ReactNode, name: string, sub: string, kind: string): QuickItem => ({
    key: `base:${ref.kind}:${ref.id}:${ref.dir}`,
    icon,
    name,
    sub,
    kind,
    run: () => {
      openPlace(ref);
    },
  });
  const folders = Object.values(useFoldersStore.getState().byBase)
    .flat()
    .filter((f) => f.dir && !f.hiddenAt)
    .flatMap((f) => {
      const wt = f.baseKind === "worktree" ? trees.find((w) => w.id === f.baseId) : undefined;
      const project = shown.get(wt?.projectId ?? f.baseId);
      if (!project || (f.baseKind === "worktree" && !wt)) return [];
      const where = wt ? `${project.name} · ${worktreeLabel(wt)}` : project.name;
      return [item({ kind: f.baseKind, id: f.baseId, dir: f.dir }, <Folder size={14} />, `/${f.dir}`, where, "Folder")];
    });
  return [
    ...[...shown.values()].map((p) => item({ kind: "project", id: p.id, dir: "" }, <Folder size={14} />, p.name, "project", "Project")),
    ...trees.map((w) =>
      item(
        { kind: "worktree", id: w.id, dir: "" },
        <GitBranch size={14} />,
        worktreeLabel(w),
        `${shown.get(w.projectId)!.name} · ${w.branch}`,
        "Worktree",
      ),
    ),
    ...folders,
    ...useSpacesStore.getState().spaces.map((s) =>
      item({ kind: "space", id: s.id, dir: "" }, <SpaceIcon space={s} size={14} />, s.name, "Space", "Space"),
    ),
    ...useVibesStore.getState().vibes.map((v) =>
      item({ kind: "vibe", id: v.id, dir: "" }, <VibeAvatar vibe={v} size={14} />, v.name, `Vibe · ${tildePath(v.folder)}`, "Vibe"),
    ),
  ];
}

/** Only what works right now: a registered command, or a page to go to. */
export function commandItems(navigate?: (to: string) => void): QuickItem[] {
  const command = (id: CommandId, name: string, icon: ReactNode): QuickItem[] =>
    commandState(id).registered && commandState(id).enabled
      ? [{ key: `cmd:${id}`, icon, name, kind: formatShortcut(id), run: () => void runCommand(id) }]
      : [];
  const page = (key: string, name: string, icon: ReactNode, to: string): QuickItem[] =>
    navigate ? [{ key: `cmd:${key}`, icon, name, run: () => navigate(to) }] : [];
  return [
    ...command("newAgent", "New agent…", <Plus size={14} />),
    ...command("newWorktree", "New worktree…", <GitBranch size={14} />),
    ...command("toggleTerminal", "Terminal", <SquareTerminal size={14} />),
    // A Vibe's folder has no content search.
    ...(useWorkspaceStore.getState().activeVibeContextId ? [] : command("searchInFiles", "Search in files", <Search size={14} />)),
    ...command("saveSpace", "Save layout as space…", <LayoutGrid size={14} />),
    ...command("addToSpace", "Add agents to a space…", <LayoutGrid size={14} />),
    ...command("splitRight", "Split right", <Columns2 size={14} />),
    ...command("splitDown", "Split down", <Rows2 size={14} />),
    ...command("hidePanel", "Toggle sidebar", <PanelLeft size={14} />),
    ...command("toggleTools", "Toggle tools pane", <PanelRight size={14} />),
    ...page("home", "Go to Home", <Home size={14} />, "/"),
    { key: "cmd:new-vibe", icon: <Sparkles size={14} />, name: "New Vibe…", run: () => openAppDialog({ kind: "new-vibe" }) },
    ...page("vibes", "Open Vibes", <Sparkles size={14} />, "/vibes"),
    ...page("settings", "Settings", <Settings size={14} />, "/settings"),
  ];
}

/** 3 = starts with, 2 = a word or path segment starts with, 1 = contains, 0 = no match. */
function score(text: string, q: string): number {
  if (!q) return 1;
  const t = text.toLowerCase();
  return t.startsWith(q) ? 3 : t.includes(` ${q}`) || t.includes(`/${q}`) ? 2 : t.includes(q) ? 1 : 0;
}

/** The best `n` matches of `q` (lower case) over name, sub and `also`. */
export function take(items: QuickItem[], q: string, n: number): QuickItem[] {
  return items
    .map((item) => [score(`${item.name} ${item.sub ?? ""} ${item.also ?? ""}`, q), item] as const)
    .filter(([s]) => s > 0)
    .sort((a, b) => b[0] - a[0])
    .slice(0, n)
    .map(([, item]) => item);
}
