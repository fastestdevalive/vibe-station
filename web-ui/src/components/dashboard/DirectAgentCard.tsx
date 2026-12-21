import type { ApiInstance } from "@/api";
import { AccountBadge } from "@/components/accounts/AccountBadge";
import { DirectAgentCardView } from "@/components/dashboard/DirectAgentCardView";
import { sessionModeId } from "@/lib/modeIcon";
import type { WorktreeCardModel } from "@/lib/worktreeCards";
import { useModeIcon } from "@/store/modesStore";

/** Binds a `kind: "direct"` card model to the agent card. */
export function DirectAgentCard({
  card,
  api,
  showProject,
  onOpen,
}: {
  card: WorktreeCardModel;
  api: ApiInstance;
  showProject: boolean;
  onOpen: () => void;
}) {
  const session = card.agents[0]!;
  const modeIconKey = useModeIcon(sessionModeId(session), api, session.modeIcon);
  return (
    <DirectAgentCardView
      session={session}
      projectLabel={showProject ? card.subtitle : null}
      modeIconKey={modeIconKey ?? undefined}
      accountMark={<AccountBadge session={session} api={api} />}
      href={`/project/${card.project.id}/${session.id}`}
      onClick={onOpen}
    />
  );
}
