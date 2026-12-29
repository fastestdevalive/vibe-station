import { GitBranch } from "lucide-react";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { ProjectIcon } from "@/components/projects/ProjectIcon";
import type { EntityRef } from "@/lib/links/entity";
import { useSessionStatus } from "@/lib/statusBadge";

/** The icon an entity has everywhere else: an agent's harness mark, a worktree's branch, a project's own icon. */
export function EntityIcon({ entity, size }: { entity: EntityRef; size: number }) {
  switch (entity.kind) {
    case "session": return <SessionHarnessIcon session={entity.record} size={size} />;
    case "worktree": return <GitBranch size={size} aria-hidden />;
    case "project": return <ProjectIcon project={entity.record} size={size} />;
  }
}

const CHIP_ICON_PX = 14;
/** The terminal frame adds 9px around its glyph, and has to fit inside the pill. */
const CHIP_FRAMED_ICON_PX = 10;

/** The icon on a link chip: a session's also carries its live status badge. */
export function EntityChipIcon({ entity }: { entity: EntityRef }) {
  return entity.kind === "session" ? <SessionChipIcon session={entity.record} /> : <EntityIcon entity={entity} size={CHIP_ICON_PX} />;
}

function SessionChipIcon({ session }: { session: Session }) {
  const { status, pr } = useSessionStatus(session);
  const framed = session.type === "agent" && session.channel !== "json";
  return (
    <StatusBadge status={status} pr={pr} size={CHIP_ICON_PX} surface="tab">
      <SessionHarnessIcon session={session} size={framed ? CHIP_FRAMED_ICON_PX : CHIP_ICON_PX} />
    </StatusBadge>
  );
}
