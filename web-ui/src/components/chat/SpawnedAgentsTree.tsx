import { useEffect, useRef } from "react";
import { Folder, TriangleAlert } from "lucide-react";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { ProjectIcon } from "@/components/projects/ProjectIcon";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import { useServerStore } from "@/hooks/useServerStore";
import { spawnedAgentDisplay, type LocationContext, type LocationPart } from "@/lib/agentLocation";
import { sessionLabel } from "@/lib/sessionLabel";
import { useVibesStore } from "@/store/vibesStore";
import { useRowOpen } from "./rowUiState";
import { spawnSummary, type SpawnRow } from "./spawnedAgents";
import { useOpenSubagent } from "./useOpenSubagent";
import "./spawned-agents.css";

/** Rows shown before "Show N more". */
const MAX_ROWS = 8;

const STATUS_TEXT = {
  starting: "Starting agent…",
  approval: "Waiting for approval",
  notStarted: "Not started",
  failed: "Agent did not start",
} as const;

interface SpawnedAgentsTreeProps {
  rows: SpawnRow[];
  /** The chat that shows the tree. */
  selfId: string | undefined;
  rowKey?: string | undefined;
  /** Opens the raw command of a call that failed. */
  onDetails: (callId: string) => void;
}

export function SpawnedAgentsTree({ rows, selfId, rowKey, onDetails }: SpawnedAgentsTreeProps) {
  const self = useServerStore((s) => s.sessions.find((x) => x.id === selfId));
  const worktrees = useServerStore((s) => s.worktrees);
  const projects = useServerStore((s) => s.projects);
  const vibes = useVibesStore((s) => s.vibes);
  const open = useOpenSubagent(self);
  const [all, setAll] = useRowOpen(rowKey != null ? `spawnmore:${rowKey}` : undefined, false);
  // Rows seen starting in this mount: only they animate in (a virtualized row remounts often; history never moves).
  const seenPending = useRef(new Set<string>());
  useEffect(() => {
    for (const r of rows) if (r.kind === "starting" || r.kind === "approval") seenPending.current.add(r.key);
  }, [rows]);
  // "Show N more" unmounts itself: move its focus to the first row it revealed.
  const listRef = useRef<HTMLUListElement>(null);
  const focusMore = useRef(false);
  useEffect(() => {
    if (!all || !focusMore.current) return;
    focusMore.current = false;
    listRef.current?.querySelectorAll<HTMLButtonElement>("button.spawn-row")[MAX_ROWS]?.focus();
  }, [all]);

  const shown = all ? rows : rows.slice(0, MAX_ROWS);
  const ctx: LocationContext = { worktrees, projects, vibes };
  const summary = spawnSummary(rows);
  return (
    <div className="spawn-turn">
      {/* The line is held without a summary too, so the tree never shrinks. */}
      <div className="spawn-turn__caption">{summary ?? "\u00a0"}</div>
      <ul ref={listRef} className="spawn-tree" role="list" aria-label="Started vst agents">
        {shown.map((row) => (
          <li key={row.key} className="spawn-tree__item">
            <Row row={row} self={self} ctx={ctx} live={seenPending.current.has(row.key)} onOpen={open} onDetails={onDetails} />
          </li>
        ))}
        {rows.length > shown.length ? (
          <li className="spawn-tree__item">
            <button
              type="button"
              className="spawn-row spawn-row--more"
              onClick={() => {
                focusMore.current = true;
                setAll(true);
              }}
            >
              Show {rows.length - shown.length} more
            </button>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

interface RowProps {
  row: SpawnRow;
  self: Session | undefined;
  ctx: LocationContext;
  live: boolean;
  onOpen: (target: Session) => void;
  onDetails: (callId: string) => void;
}

/** One `<button>` for every state of a row, so focus stays when a spinner becomes an agent. */
function Row({ row, self, ctx, live, onOpen, onDetails }: RowProps) {
  if (row.kind !== "agent") {
    const placeholder = row.kind === "placeholder";
    const failed = row.kind === "failed";
    return (
      <button
        type="button"
        className={`spawn-row spawn-row--quiet${placeholder ? " spawn-row--placeholder" : ""}${failed ? " spawn-row--details" : ""}`}
        aria-disabled={failed ? undefined : true}
        aria-hidden={placeholder || undefined}
        tabIndex={placeholder ? -1 : undefined}
        onClick={failed ? () => onDetails(row.callId) : undefined}
      >
        {row.kind === "starting" ? (
          <span className="spawn-row__slot" aria-hidden="true">
            <span className="chat-spinner spawn-row__spin" />
          </span>
        ) : null}
        {failed ? <TriangleAlert size={14} className="spawn-row__warn" aria-hidden="true" /> : null}
        {row.kind === "approval" || row.kind === "notStarted" ? <span className="spawn-row__slot" aria-hidden="true" /> : null}
        <span className="spawn-row__name">{row.kind === "placeholder" ? "\u00a0" : STATUS_TEXT[row.kind]}</span>
        {failed ? <span className="spawn-row__meta">Details</span> : null}
      </button>
    );
  }

  const { record, session, ended } = row;
  // The record draws a row the store no longer (or does not yet) has.
  const target = session ?? record!;
  const icon = (session ?? {
    type: "agent",
    modeIcon: record!.modeIcon,
    cli: record!.cli ?? undefined,
    channel: record!.channel ?? undefined,
  }) as Session;
  const worktree = ctx.worktrees.find((w) => w.id === target.worktreeId);
  const agentName = sessionLabel({ name: target.name ?? null, isMain: target.isMain, type: "agent" });
  const { name, location } = spawnedAgentDisplay(
    {
      worktreeId: target.worktreeId,
      projectId: target.projectId,
      vibeId: target.vibeId ?? null,
      dir: target.dir ?? null,
      branch: worktree?.branch ?? record?.branch ?? null,
      worktreeName: record?.worktreeName ?? null,
      name: target.name ?? null,
      nameSource: target.nameSource ?? null,
      isMain: target.isMain,
      createdNewWorktree: record?.createdNewWorktree ?? row.newWorktree ?? false,
    },
    agentName,
    self ?? { worktreeId: null, projectId: null },
    ctx,
  );
  const where = location.map((p) => p.text).join(", ");
  const label = [name, where].filter(Boolean).join(", ");
  const openable = !!session && !!self;
  return (
    <button
      type="button"
      className={[
        "spawn-row",
        openable ? "" : "spawn-row--quiet",
        session?.archivedAt || ended ? "spawn-row--muted" : "",
        live ? "spawn-row--in" : "",
        name && location.length > 0 ? "spawn-row--located" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-disabled={openable ? undefined : true}
      aria-label={openable ? `Open ${label}` : ended ? `${label}, ended` : label}
      title={label}
      onClick={openable ? () => onOpen(session) : undefined}
    >
      <SessionHarnessIcon session={icon} size={14} className="spawn-row__icon" />
      {name ? <span className="spawn-row__name">{name}</span> : null}
      {location.length > 0 ? (
        <span className="spawn-row__where">
          {location.map((p) => (
            <Part key={p.kind} part={p} ctx={ctx} />
          ))}
        </span>
      ) : null}
      {ended ? <span className="spawn-row__meta">Ended</span> : null}
    </button>
  );
}

function Part({ part, ctx }: { part: LocationPart; ctx: LocationContext }) {
  const project = part.kind === "project" ? ctx.projects.find((p) => p.id === part.projectId) : undefined;
  return (
    <>
      {project ? <ProjectIcon project={project} size={12} /> : null}
      {part.kind === "worktree" ? <WorktreeIcon size={12} /> : null}
      {part.kind === "folder" ? <Folder size={12} aria-hidden="true" /> : null}
      <span className="spawn-row__part">{part.text}</span>
    </>
  );
}
