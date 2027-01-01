import { useEffect, useRef, useState } from "react";
import { openAgent } from "@/components/map/mapNavigation";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Folder as FolderIcon,
  FolderRoot,
  GitBranch,
  Pencil,
  Plus,
  X,
} from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session, Space, SpaceMember } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { BUCKETS } from "@/components/dashboard/buckets";
import { useDashboardViewState } from "@/components/dashboard/useDashboardViewState";
import { OVERVIEW_KANBAN_MIN_PX, useNarrowContainer } from "@/components/dashboard/useNarrowContainer";
import { dndData, useDropZone } from "@/components/dnd/AppDndProvider";
import type { DragSource } from "@/components/dnd/types";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { openNewAgentDraft } from "@/lib/projectDraft";
import { openAppDialog } from "@/lib/appDialogs";
import { openBase, openBaseInNewWindow } from "@/lib/baseRoutes";
import { bucketForRollup, type DashboardBucket } from "@/lib/bucketForRollup";
import { formatShortcut } from "@/lib/shortcuts";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { spaceAgentCount, spaceNeedsYou, spaceSessionIds } from "@/lib/spaceMembership";
import { resolveSessionStatus, useSessionStatus } from "@/lib/statusBadge";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { removeFromSpace, spaceRef } from "./spaceActions";
import { DASHBOARD_LIST } from "./spaceDrop";
import { plural, projectName, sessionPlace } from "./spaceData";
import { SpaceIcon } from "./SpaceIcon";
import "@/components/dashboard/baseDashboard.css";
import "@/styles/spaces.css";

interface Card {
  key: string;
  baseKind: "project" | "worktree";
  baseId: string;
  projectId: string;
  agents: Session[];
  whole?: SpaceMember;
  folders: Map<string, SpaceMember>;
}

/** One card per worktree / project root that has members, in member order. */
function buildCards(space: Space, agents: Session[], worktrees: { id: string; projectId: string }[]): Card[] {
  const cards = new Map<string, Card>();
  const card = (baseKind: Card["baseKind"], baseId: string): Card => {
    const key = `${baseKind}:${baseId}`;
    let c = cards.get(key);
    if (!c) {
      const projectId = baseKind === "project" ? baseId : (worktrees.find((w) => w.id === baseId)?.projectId ?? "");
      cards.set(key, (c = { key, baseKind, baseId, projectId, agents: [], folders: new Map() }));
    }
    return c;
  };
  for (const s of agents) {
    const baseId = s.worktreeId ?? s.projectId;
    if (baseId) card(s.worktreeId ? "worktree" : "project", baseId).agents.push(s);
  }
  for (const m of space.members) {
    if (!m.baseId) continue;
    if (m.kind === "worktree") card("worktree", m.baseId).whole = m;
    else if (m.kind === "folder" && m.baseKind) card(m.baseKind, m.baseId).folders.set(m.dir ?? "", m);
  }
  return [...cards.values()];
}

function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="space-row__remove" aria-label={label} title={label} onClick={onClick}>
      <X size={12} aria-hidden />
    </button>
  );
}

function CollapseButton({
  title,
  collapsed,
  onToggle,
}: {
  title: string;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const label = collapsed ? `Expand ${title}` : `Collapse ${title}`;
  return (
    <button
      type="button"
      className="space-card__collapse"
      aria-expanded={!collapsed}
      aria-label={label}
      title={label}
      onClick={onToggle}
    >
      {collapsed ? <ChevronRight size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
    </button>
  );
}

function AgentRow({
  api,
  space,
  session,
  note,
  showNeedBadge = true,
}: {
  api: ApiInstance;
  space: Space;
  session: Session;
  note?: string;
  showNeedBadge?: boolean;
}) {
  const member = space.members.find((m) => m.sessionId === session.id);
  const source: DragSource = member
    ? { kind: "space-member", spaceId: space.id, memberId: member.id, list: `${DASHBOARD_LIST}${space.id}` }
    : { kind: "session", sessionId: session.id };
  const id = `${DASHBOARD_LIST}${space.id}:${session.id}`;
  const drag = useDraggable({ id, data: dndData({ source, preview: () => sessionLabel(session) }) });
  const drop = useDroppable({ id, data: dndData({ drop: { kind: "row", row: source, zone: "after" } }) });
  const zone = useDropZone(id);
  const { status, pr } = useSessionStatus(session);
  const name = sessionLabel(session);
  const removable = member && !member.id.startsWith("rule:");
  return (
    <div
      ref={(el) => {
        drag.setNodeRef(el);
        drop.setNodeRef(el);
      }}
      className={`space-row${zone === "before" || zone === "after" ? ` space-row--${zone}` : ""}`}
    >
      <button
        type="button"
        className="space-row__main"
        title={`Open ${name} here, in ${space.name}`}
        onClick={() => openAgent(session.id, { inSpace: space.id })}
        {...drag.listeners}
      >
        <StatusBadge status={status} pr={pr} size={14} surface="card">
          <SessionHarnessIcon session={session} size={14} />
        </StatusBadge>
        <span className="space-row__name">{name}</span>
        {showNeedBadge && (status === "needs_approval" || status === "waiting_for_human") ? (
          <span className="space-row__need">needs you</span>
        ) : null}
        {note ? <span className="space-row__note">{note}</span> : null}
      </button>
      {removable ? (
        <RemoveButton label={`Remove ${name} from ${space.name}`} onClick={() => void removeFromSpace(api, space.id, member)} />
      ) : null}
    </div>
  );
}

function PlaceCard({
  api,
  space,
  card,
  collapsed,
  onToggleCollapse,
}: {
  api: ApiInstance;
  space: Space;
  card: Card;
  collapsed: boolean;
  onToggleCollapse: () => void;
}) {
  const worktree = useServerStore((s) => (card.baseKind === "worktree" ? s.worktrees.find((w) => w.id === card.baseId) : undefined));
  const folders = useFoldersStore((s) => s.byBase[folderListKey(card.baseKind, card.baseId)]);
  const title = `${projectName(card.projectId)} · ${card.baseKind === "worktree" ? (worktree ? worktreeLabel(worktree) : "worktree") : "project root"}`;
  const dirs = [...new Set([...card.agents.map((a) => a.dir ?? ""), ...card.folders.keys()])].sort();
  return (
    <section className="bdash__card space-card">
      <header className="space-card__head">
        <button type="button" className="space-card__title" onClick={() => openBase({ kind: card.baseKind, id: card.baseId, dir: "" })}>
          {card.baseKind === "worktree" ? <GitBranch size={14} aria-hidden /> : <FolderRoot size={14} aria-hidden />}
          <span>{title}</span>
        </button>
        {card.whole ? <span className="space-tag" title="Agents started there later join on their own">whole worktree</span> : null}
        {worktree?.hiddenAt ? <span className="space-tag">archived</span> : null}
        {card.whole ? (
          <RemoveButton label={`Remove ${title} from ${space.name}`} onClick={() => void removeFromSpace(api, space.id, card.whole!)} />
        ) : null}
        <CollapseButton title={title} collapsed={collapsed} onToggle={onToggleCollapse} />
      </header>
      {!collapsed && dirs.length > 0 ? (
        <div className="space-card__body">
          {dirs.map((dir) => {
            const own = card.folders.get(dir);
            const under = [...card.folders.keys()].find((d) => d !== dir && (d === "" || dir.startsWith(`${d}/`)));
            const here = card.agents.filter((a) => (a.dir ?? "") === dir);
            const anyBelow = card.agents.some((a) => dir === "" || (a.dir ?? "") === dir || (a.dir ?? "").startsWith(`${dir}/`));
            return (
              <div key={dir || "."}>
                {dir ? (
                  <div className="space-row space-row--folder">
                    <span className="space-row__main">
                      <FolderIcon size={14} aria-hidden />
                      <span className="space-row__name space-row__name--mono">/{dir}</span>
                      {own && !card.whole ? <span className="space-tag">whole folder</span> : null}
                      {!own && under !== undefined && !card.whole ? <span className="space-tag">in /{under}</span> : null}
                      {folders?.find((f) => f.dir === dir)?.hiddenAt ? <span className="space-tag">archived</span> : null}
                      {own && !anyBelow ? <span className="space-row__note">no agents yet</span> : null}
                    </span>
                    {own ? <RemoveButton label={`Remove /${dir} from ${space.name}`} onClick={() => void removeFromSpace(api, space.id, own)} /> : null}
                  </div>
                ) : null}
                {here.map((a) => (
                  <AgentRow key={a.id} api={api} space={space} session={a} />
                ))}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

type SpaceGrouping = "status" | "projects";

const GROUPING_OPTIONS: { value: SpaceGrouping; label: string }[] = [
  { value: "status", label: "By status" },
  { value: "projects", label: "By projects" },
];

/** A space's Dashboard tab. */
export function SpaceDashboard({ api, spaceId }: { api: ApiInstance; spaceId: string }) {
  const space = useSpacesStore((s) => s.spaces.find((x) => x.id === spaceId));
  const loaded = useSpacesStore((s) => s.loaded);
  const sessions = useServerStore((s) => s.sessions);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const vibes = useVibesStore((s) => s.vibes);
  const [grouping, setGrouping] = useState<SpaceGrouping>("status");
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const { showFinished, setShowFinished } = useDashboardViewState();
  const dashRef = useRef<HTMLDivElement | null>(null);
  const narrow = useNarrowContainer(dashRef, OVERVIEW_KANBAN_MIN_PX);

  useEffect(() => {
    setCollapsedKeys(new Set());
  }, [spaceId]);

  // The same element as the loaded page, so the width watch is attached from the first render.
  if (!space) return <div ref={dashRef} className="bdash space-hint">{loaded ? "This space was deleted." : null}</div>;

  const members = spaceSessionIds(space, sessions).flatMap((id) => sessions.find((s) => s.id === id) ?? []);
  const chats = members.filter((s) => s.vibeId);
  const agents = members.filter((s) => !s.vibeId);
  const cards = buildCards(space, agents, worktrees);
  const needs = spaceNeedsYou(space, sessions, sessionStates);
  const places = cards.length;
  const projects = new Set(cards.map((c) => c.projectId)).size;
  const desktop = "__TAURI_INTERNALS__" in window;

  const hasGroups = cards.length > 0 || chats.length > 0;
  const allGroupKeys = [...(chats.length > 0 ? ["vibes"] : []), ...cards.map((c) => c.key)];
  const anyExpanded = allGroupKeys.some((k) => !collapsedKeys.has(k));

  const toggleCollapsed = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const bucketed = new Map<DashboardBucket, Session[]>();
  for (const s of members) {
    const { status, pr } = resolveSessionStatus(s, sessionStates, sessions, worktrees);
    const bucket = bucketForRollup(status, pr);
    const list = bucketed.get(bucket);
    if (list) list.push(s);
    else bucketed.set(bucket, [s]);
  }
  const columns = BUCKETS.filter((b) => b.key !== "finished" || showFinished);
  const addExisting = () => openAppDialog({ kind: "add-agents", spaceId });
  const newAgent = () => void openNewAgentDraft(api, { base: spaceRef(spaceId), spaceId });
  const actions = (
    <>
      <button
        type="button"
        className="btn btn--secondary"
        title={`Search agents and worktrees in every project (${formatShortcut("addToSpace")})`}
        onClick={addExisting}
      >
        Add existing
      </button>
      <button type="button" className="btn btn--primary" onClick={newAgent}>
        <Plus size={14} aria-hidden /> New agent
      </button>
    </>
  );
  const empty = (
    <section className="bdash__card space-empty">
      <p className="space-hint">Nothing here yet. Start an agent, add ones you already have, or drag rows from the sidebar.</p>
      <div className="space-empty__actions">{actions}</div>
    </section>
  );
  const statusCard = (s: Session) => (
    <div key={s.id} className="bdash__card space-status-card">
      <AgentRow api={api} space={space} session={s} note={sessionPlace(s)} showNeedBadge={false} />
    </div>
  );

  return (
    <div ref={dashRef} className={narrow ? "bdash space-dash" : "bdash bdash--wide space-dash"}>
      <header className="bdash__head">
        <SpaceIcon space={space} size={30} />
        <div className="bdash__title">
          <h2 className="bdash__name" title={space.name}>{space.name}</h2>
          <div className="bdash__meta">
            Space · {plural(spaceAgentCount(space, sessions), "agent")}
            {places ? ` from ${plural(places, "place")} in ${plural(projects, "project")}` : ""}
            {needs ? (
              <>
                {" · "}
                <span className="space-dash__needs">{`${needs} need${needs > 1 ? "" : "s"} you`}</span>
              </>
            ) : null}
          </div>
        </div>
        <button type="button" className="btn btn--secondary" onClick={() => openAppDialog({ kind: "space-name", spaceId })}>
          <Pencil size={14} aria-hidden /> Rename…
        </button>
        <button type="button" className="btn btn--secondary" onClick={() => openBaseInNewWindow(spaceRef(spaceId))}>
          <Copy size={14} aria-hidden /> Open in new {desktop ? "window" : "tab"}
        </button>
        {actions}
      </header>

      <div className="bdash__toolbar">
        <SegmentedControl
          options={GROUPING_OPTIONS}
          value={grouping}
          onChange={(v) => setGrouping(v as SpaceGrouping)}
        />
        <div className="dashboard-header__actions">
          {grouping === "status" ? (
            <label className="dashboard-header__show-finished">
              <input type="checkbox" checked={showFinished} onChange={(e) => setShowFinished(e.target.checked)} />
              Show finished
            </label>
          ) : null}
          {grouping === "projects" && hasGroups ? (
            <button
              type="button"
              className="space-dash__collapse-all"
              aria-label={anyExpanded ? "Collapse all" : "Expand all"}
              title={anyExpanded ? "Collapse all" : "Expand all"}
              onClick={() => setCollapsedKeys(anyExpanded ? new Set(allGroupKeys) : new Set())}
            >
              {anyExpanded ? <ChevronsDownUp size={15} aria-hidden /> : <ChevronsUpDown size={15} aria-hidden />}
            </button>
          ) : null}
        </div>
      </div>

      {grouping === "status" ? (
        members.length === 0 ? (
          cards.length > 0 ? (
            <section className="bdash__card space-empty">
              <p className="space-hint">No agents in these places yet. Switch to By projects to see pinned places.</p>
              <div className="space-empty__actions">{actions}</div>
            </section>
          ) : (
            empty
          )
        ) : narrow ? (
          <div className="space-status-list">
            {columns.every((b) => !bucketed.has(b.key)) ? (
              <p className="space-hint">Only finished agents. Turn on Show finished.</p>
            ) : null}
            {columns.map((bucket) => {
              const list = bucketed.get(bucket.key);
              return list ? (
                <section key={bucket.key} className="dashboard-section">
                  <div className="dashboard-section__label">
                    {bucket.label} ({list.length})
                  </div>
                  {list.map(statusCard)}
                </section>
              ) : null;
            })}
          </div>
        ) : (
          <div className={`dashboard-kanban space-kanban${showFinished ? " dashboard-kanban--with-finished" : ""}`}>
            {columns.map((bucket) => {
              const list = bucketed.get(bucket.key) ?? [];
              const Icon = bucket.icon;
              return (
                <div key={bucket.key} className={`dashboard-kanban__col dashboard-kanban__col--${bucket.colClass}`}>
                  <div className="dashboard-kanban__col-header">
                    <span className="dashboard-kanban__col-title">
                      <Icon size={13} className="dashboard-kanban__col-icon" aria-hidden="true" />
                      {bucket.label}
                    </span>
                    <span className="dashboard-kanban__col-count">{list.length}</span>
                  </div>
                  {list.length === 0 ? <p className="wbody__empty">{bucket.empty}</p> : null}
                  <div className="space-kanban__list">{list.map(statusCard)}</div>
                </div>
              );
            })}
          </div>
        )
      ) : hasGroups ? (
        <div className="space-grid">
          {chats.length ? (
            <section className="bdash__card space-card">
              <header className="space-card__head">
                <span className="space-card__title">Vibes</span>
                <CollapseButton
                  title="Vibes"
                  collapsed={collapsedKeys.has("vibes")}
                  onToggle={() => toggleCollapsed("vibes")}
                />
              </header>
              {!collapsedKeys.has("vibes") && (
                <div className="space-card__body">
                  {chats.map((s) => (
                    <AgentRow key={s.id} api={api} space={space} session={s} note={vibes.find((v) => v.id === s.vibeId)?.name} />
                  ))}
                </div>
              )}
            </section>
          ) : null}
          {cards.map((c) => (
            <PlaceCard
              key={c.key}
              api={api}
              space={space}
              card={c}
              collapsed={collapsedKeys.has(c.key)}
              onToggleCollapse={() => toggleCollapsed(c.key)}
            />
          ))}
        </div>
      ) : (
        empty
      )}
      <p className="bdash__note">
        A space only gathers: removing an agent here doesn't stop it or move it out of its project.
      </p>
    </div>
  );
}
