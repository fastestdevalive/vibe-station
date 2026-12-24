import type { ApiInstance } from "@/api";
import { AccountBadge } from "@/components/accounts/AccountBadge";
import { DirectAgentCardView } from "@/components/dashboard/DirectAgentCardView";
import { useApprovalPreview } from "@/components/permissions/useSessionPermissions";
import { sessionPath } from "@/components/sidebar/useSidebarData";
import type { WorktreeCardModel } from "@/lib/worktreeCards";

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
  // `card.agents` carry LIVE state, so no second `sessionStates` lookup here.
  const { needsApproval, preview } = useApprovalPreview(api, session);
  return (
    <DirectAgentCardView
      session={session}
      projectLabel={showProject ? card.subtitle : null}
      accountMark={<AccountBadge session={session} api={api} />}
      approval={needsApproval ? { preview } : null}
      href={sessionPath(session)}
      onClick={onOpen}
    />
  );
}
