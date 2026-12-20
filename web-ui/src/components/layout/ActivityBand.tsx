import type { ComponentType } from "react";
import { Bot, Eye, Globe, ListChecks, Pencil, Plug, Search, Shield, SquareTerminal, Wrench } from "lucide-react";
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

/** An agent's pending approval, as the band shows it. */
export interface BandApproval {
  /** Short preview of the first pending request (Rich Chat only), if known. */
  preview: string | null;
}

/** "Needs approval" plus the preview, for the band and the name link's title. */
export function approvalText(approval: BandApproval): string {
  return approval.preview ? `Needs approval · ${approval.preview}` : "Needs approval";
}

/**
 * Bottom band of a dashboard card: the agent's last tool call (a ring while it
 * works, the tool's glyph otherwise) and, at the right, the PR chip. Renders
 * nothing when it has neither. `agent` is the card's own agent for a direct
 * agent and the main agent for a worktree; pass its LIVE state.
 *
 * `approval` set: the agent waits on a permission prompt. The band then shows
 * "Needs approval" (with the request's preview) in place of the tool call, on
 * any channel, since that is what the user must act on.
 */
export function ActivityBand({
  agent,
  pr,
  approval,
}: {
  agent: ActivitySource | null | undefined;
  pr?: PrStatus | null;
  approval?: BandApproval | null;
}) {
  const activity = approval ? null : agentActivity(agent);
  const chip = pr != null && hasPrChip(pr);
  if (!approval && !activity && !chip) return null;
  const Glyph = activity ? ACTIVITY_GLYPH[activity.kind] : null;
  return (
    <div className="acard__band">
      <span className="acard__act" title={approval ? approvalText(approval) : activity?.text}>
        {approval ? (
          <>
            <Shield size={13} className="acard__act-ico acard__act-ico--approval" aria-hidden="true" />
            <span className="acard__act-t">
              Needs approval
              {approval.preview ? (
                <>
                  {" · "}
                  <code>{approval.preview}</code>
                </>
              ) : null}
            </span>
          </>
        ) : activity && Glyph ? (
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
