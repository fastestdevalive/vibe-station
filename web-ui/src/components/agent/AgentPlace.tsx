import type { Session } from "@/api/types";
import { useAgentSpot } from "@/components/layout/agentPanes";
import { PlaceIcon } from "@/components/shared/PlacedName";
import { sessionPlace } from "@/components/spaces/spaceData";
import { usePlaceNames } from "@/hooks/usePlaceLabel";
import { placeLabel, placeText } from "@/lib/placeLabel";

/**
 * The start of an agent bar: the place its agent lives in, and a slash. It is a label, not a control; with other agents of
 * that place alongside, only the icon is left.
 */
export function AgentPlace({ session, beside }: { session: Session; beside?: Session | undefined }) {
  const names = usePlaceNames();
  const spot = useAgentSpot(session.id);
  const place = placeLabel(session, names, beside);
  if (!place) return null;
  const branch = names.worktrees.find((w) => w.id === session.worktreeId)?.branch;
  const where = sessionPlace(session);
  const title = branch && !where.includes(branch) ? `${where}\n${branch}` : where;
  return (
    <>
      <span className="agent-bar__place" data-icon-only={spot?.crowded ? "" : undefined} title={title}>
        <PlaceIcon place={place} />
        <span className="place__text">{placeText(place)}</span>
      </span>
      <span className="agent-bar__slash" aria-hidden="true">
        /
      </span>
    </>
  );
}
