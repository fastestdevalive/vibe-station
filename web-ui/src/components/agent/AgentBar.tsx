import type { ReactNode } from "react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { SubagentRow } from "@/components/chat/SubagentRow";
import { useOpenSubagent } from "@/components/chat/useOpenSubagent";
import { ResetPendingBar } from "@/components/layout/ResetPendingBar";
import { DoneTag, StatusBadge } from "@/components/layout/StatusBadge";
import { sessionCli } from "@/lib/accounts";
import { cliDisplayName } from "@/lib/cliNames";
import { sessionLabel } from "@/lib/sessionLabel";
import { useSessionStatus } from "@/lib/statusBadge";
import { useModesStore } from "@/store/modesStore";
import { useAgentPaneBar } from "./useAgentPaneBar";

interface AgentBarProps {
  api: ApiInstance;
  session: Session;
  /** `chat` floats over the transcript with a fade; `terminal` is a strip in the terminal's colour. */
  variant: "chat" | "terminal";
  /** Terminal only: the attach button, right after the name. */
  attach?: ReactNode;
  /** Schedule (terminal) or Find (Rich Chat). */
  control?: ReactNode;
  /** The one ⋮ menu. */
  menu: ReactNode;
  /** Terminal only: the account switch, right of ⋮. */
  account?: ReactNode;
  /** Where this agent lives, before its name (a Vibe chat: `‹ [avatar] Vibe /`). */
  crumb?: ReactNode;
}

/**
 * The one row on top of an agent: `place / ‹ parent ↳ name [attach] … Subagents [chips] [+] [pill] [control] [⋮] [account]`.
 * In a split without a tab strip it stands in for the strip (`useAgentPaneBar`).
 */
export function AgentBar({ api, session, variant, attach, control, menu, account, crumb }: AgentBarProps) {
  const onOpen = useOpenSubagent(session);
  const modes = useModesStore((s) => s.modes);
  const { status, pr } = useSessionStatus(session);
  const name = sessionLabel(session);
  const cli = sessionCli(session, modes);
  const pane = useAgentPaneBar(session, name);
  return (
    <div className={`agent-bar agent-bar--${variant}`} data-testid="agent-bar" {...pane.barProps}>
      {crumb}
      <SubagentRow session={session} api={api} onOpen={onOpen} placed={!!crumb}>
        <span className="agent-bar__me" data-agent-icon-first {...pane.nameProps} title={cli ? `${name} · ${cliDisplayName(cli)}` : name}>
          <StatusBadge status={status} pr={pr} size={14} surface="tab-active">
            <SessionHarnessIcon session={session} size={14} />
          </StatusBadge>
          <span className="agent-bar__name" data-agent-name>{name}</span>
          {status === "done" ? <DoneTag /> : null}
        </span>
        {attach}
      </SubagentRow>
      <ResetPendingBar api={api} sessionId={session.id} />
      {control}
      {menu}
      {account}
      {pane.controls}
    </div>
  );
}
