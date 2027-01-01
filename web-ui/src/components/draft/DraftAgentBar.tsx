import type { HTMLAttributes } from "react";
import { CornerDownRight } from "lucide-react";
import { useMatch, useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { CliId, Session } from "@/api/types";
import { AgentPlace } from "@/components/agent/AgentPlace";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { SubagentItem } from "@/components/chat/SubagentItem";
import { SubagentRow } from "@/components/chat/SubagentRow";
import { useOpenSubagent } from "@/components/chat/useOpenSubagent";
import { useAgentPaneBar } from "@/components/agent/useAgentPaneBar";
import { ActionsHost } from "@/components/layout/TopActionsSlot";
import { routeForSession } from "@/lib/openSession";
import { draftWorktreeId } from "@/lib/projectDraft";
import { draftLabel } from "@/lib/sessionLabel";

/**
 * Opens an agent from a draft's bar. On a `/draft/*` page there is no pane to switch in place, so even an agent in the
 * same checkout is reached by its route.
 */
function useOpenFromDraft(from: Session | undefined): (target: Session) => void {
  const open = useOpenSubagent(from);
  const navigate = useNavigate();
  const isPage = !!useMatch("/draft/*");
  return isPage ? (target) => navigate(routeForSession(target)) : open;
}

/** On a `/draft/*` page the bar is the window's top row: it moves the window and leaves room for the actions chip. */
function Bar({ children, ...props }: HTMLAttributes<HTMLDivElement>) {
  const isPage = !!useMatch("/draft/*");
  return (
    <div
      className="agent-bar agent-bar--chat"
      data-testid="draft-agent-bar"
      data-tauri-drag-region={isPage ? "deep" : undefined}
      {...props}
    >
      {children}
      {isPage ? <ActionsHost zone="agent" /> : null}
    </div>
  );
}

function Me({ icon, name, ...props }: HTMLAttributes<HTMLSpanElement> & { icon: Session; name: string }) {
  return (
    <span className="agent-bar__me" data-agent-icon-first title={name} {...props}>
      <SessionHarnessIcon session={icon} size={14} />
      <span className="agent-bar__name" data-agent-name>{name}</span>
    </span>
  );
}

/**
 * A new agent's bar: the same breadcrumb a running agent has (`AgentBar`), with the name its tab shows, taken from
 * what is typed until the agent is started and named.
 */
export function DraftAgentBar({ api, session }: { api: ApiInstance; session: Session }) {
  const onOpen = useOpenFromDraft(session);
  const name = session.name?.trim() || draftLabel(session.draftPrompt);
  // Alone in a split, it stands in for the tab strip like any agent's bar.
  const pane = useAgentPaneBar(session, name);
  // A full-screen draft aimed at an existing worktree only has it in its config until Start.
  const placed = { ...session, worktreeId: session.worktreeId ?? draftWorktreeId(session) ?? null };
  return (
    <Bar {...pane.barProps}>
      <SubagentRow session={placed} api={api} onOpen={onOpen}>
        <Me icon={session} name={name} {...pane.nameProps} />
      </SubagentRow>
      {pane.controls}
    </Bar>
  );
}

/** The same bar for a draft with no session yet: a new subagent (its parent is the way back) or a new Vibe chat. */
export function LocalDraftAgentBar({
  parent,
  vibeId,
  cli,
  isJson,
  prompt,
}: {
  parent: Session | undefined;
  vibeId: string | null;
  cli: string | undefined;
  isJson: boolean;
  prompt: string;
}) {
  const onOpen = useOpenFromDraft(parent);
  if (!parent && !vibeId) return null;
  const stub = { type: "agent", cli: cli as CliId | undefined, channel: isJson ? "json" : "tmux" } as Session;
  return (
    <Bar>
      {parent ? (
        <>
          <span className="agent-bar__crumb">
            <SubagentItem relation="parent" variant="crumb" target={parent} self={parent} onOpen={onOpen} />
          </span>
          <CornerDownRight size={12} className="agent-bar__sub" aria-hidden="true" />
        </>
      ) : (
        <AgentPlace session={{ id: "", vibeId } as Session} />
      )}
      <Me icon={stub} name={draftLabel(prompt)} />
    </Bar>
  );
}
