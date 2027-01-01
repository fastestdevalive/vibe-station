import { Folder as FolderIcon } from "lucide-react";
import { openAgent } from "@/components/map/mapNavigation";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { openBase } from "@/lib/baseRoutes";
import type { BaseRef } from "@/lib/baseLayout";
import { sessionLabel } from "@/lib/sessionLabel";
import type { FolderRow } from "./useBaseDashboardData";
import { AgentRow } from "./WorktreeCard";

export function AgentList({
  api,
  agents,
  whereOf,
}: {
  api: ApiInstance;
  agents: Session[];
  whereOf?: (s: Session) => string | undefined;
}) {
  if (agents.length === 0) return null;
  return (
    <ul className="wcard__rows">
      {agents.map((s) => (
        <AgentRow key={s.id} session={s} api={api} where={whereOf?.(s)} onClick={() => openAgent(s.id)} />
      ))}
    </ul>
  );
}

/** "↳ parent" for a subagent. */
export function parentNote(all: Session[]): (s: Session) => string | undefined {
  return (s) => {
    const parent = s.parentSessionId ? all.find((x) => x.id === s.parentSessionId) : undefined;
    return parent ? `↳ ${sessionLabel(parent)}` : undefined;
  };
}

export function FolderList({ base, folders }: { base: BaseRef; folders: FolderRow[] }) {
  return (
    <>
      {folders.map((f) => (
        <button
          key={f.dir}
          type="button"
          className="bdash__row"
          title={`Open /${f.dir}: its own agents and tabs`}
          onClick={() => openBase({ ...base, dir: f.dir })}
        >
          <FolderIcon size={14} aria-hidden="true" />
          <span className="bdash__grow bdash__mono">/{f.dir}</span>
          <span className="bdash__side">
            {f.count} agent{f.count === 1 ? "" : "s"}
            {f.activityAt ? (
              <>
                {" · "}
                <RelativeTime at={f.activityAt} />
              </>
            ) : null}
          </span>
        </button>
      ))}
    </>
  );
}
