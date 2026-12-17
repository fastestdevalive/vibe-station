import type { ComponentType } from "react";
import { Bot, Eye, Globe, ListChecks, Pencil, Plug, Search, SquareTerminal, Wrench } from "lucide-react";
import type { PrStatus, Session } from "@/api/types";
import { PrChip, hasPrChip } from "@/components/layout/PrChip";
import { toolActivityLabel, type ToolActivityKind } from "@/lib/toolActivityLabel";
import "./AgentCard.css";

const ACTIVITY_GLYPH: Record<ToolActivityKind, ComponentType<{ size?: number; className?: string; "aria-hidden"?: boolean | "true" }>> = {
  edit: Pencil,
  read: Eye,
  run: SquareTerminal,
  search: Search,
  web: Globe,
  agent: Bot,
  plan: ListChecks,
  mcp: Plug,
  other: Wrench,
};

type ActivitySource = Pick<Session, "state" | "channel" | "lastTool">;

/** The band label of one agent. Terminal agents have no structured tool events, so no label. */
export function agentActivity(agent: ActivitySource | null | undefined) {
  if (!agent || agent.channel !== "json") return null;
  return toolActivityLabel(agent.lastTool, agent.state === "working" ? "present" : "past");
}

/**
 * Bottom band of a dashboard card: the agent's last tool call (a ring while it
 * works, the tool's glyph otherwise) and, at the right, the PR chip. Renders
 * nothing when it has neither. `agent` is the card's own agent for a direct
 * agent and the main agent for a worktree; pass its LIVE state.
 */
export function ActivityBand({ agent, pr }: { agent: ActivitySource | null | undefined; pr?: PrStatus | null }) {
  const activity = agentActivity(agent);
  const chip = pr != null && hasPrChip(pr);
  if (!activity && !chip) return null;
  const Glyph = activity ? ACTIVITY_GLYPH[activity.kind] : null;
  return (
    <div className="acard__band">
      <span className="acard__act" title={activity?.text}>
        {activity && Glyph ? (
          <>
            {agent?.state === "working" ? (
              <span className="acard__act-ring" aria-hidden="true" />
            ) : (
              <Glyph size={13} className="acard__act-ico" aria-hidden="true" />
            )}
            <span className="acard__act-t">
              {activity.verb}
              {activity.target ? (
                <>
                  {" "}
                  <code>{activity.target}</code>
                </>
              ) : null}
            </span>
          </>
        ) : null}
      </span>
      {chip ? <PrChip pr={pr} /> : null}
    </div>
  );
}
