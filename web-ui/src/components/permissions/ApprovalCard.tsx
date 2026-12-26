import { useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  Globe,
  Lightbulb,
  ListChecks,
  Pencil,
  Search,
  Terminal,
} from "lucide-react";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type {
  McpHostKind,
  PendingPermission,
  PermissionAnswerChoice,
  ToolKind,
} from "@/api/types";
import { StatusDot } from "@/components/layout/StatusDot";
import { appDisplayName } from "@/components/mcp/mcpLabels";
import { useIsMobile } from "@/hooks/useIsMobile";
import { usePermissionsStore } from "@/store/permissionsStore";
import {
  allowKindLabel,
  approvalAriaLabel,
  approvalQuestion,
  urlHost,
} from "./permissionLabels";
import "./permissions.css";

export interface ApprovalCardProps {
  api: Pick<ApiInstance, "answerSessionPermission">;
  sessionId: string;
  pending: PendingPermission[];
  /** The connected MCP app that started this agent, if one did. */
  startedBy?: string;
  startedByHost?: McpHostKind;
}

function KindIcon({ kind }: { kind: ToolKind | null }) {
  const props = { size: 14, "aria-hidden": true as const, style: { color: "var(--fg-muted)", flex: "none" } };
  switch (kind) {
    case "execute":
      return <Terminal {...props} />;
    case "edit":
    case "delete":
    case "move":
      return <Pencil {...props} />;
    case "fetch":
      return <Globe {...props} />;
    case "search":
      return <Search {...props} />;
    case "read":
      return <FileText {...props} />;
    case "think":
      return <Lightbulb {...props} />;
    case "switch_mode":
      return <ListChecks {...props} />;
    default:
      return <ExternalLink {...props} />;
  }
}

function diffStats(diffText: string): { adds: number; dels: number; lines: string[] } {
  const rawLines = diffText.split("\n");
  let adds = 0;
  let dels = 0;
  for (const line of rawLines) {
    if (line.startsWith("+") && !line.startsWith("+++")) adds += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) dels += 1;
  }
  return { adds, dels, lines: rawLines.slice(0, 8) };
}

export function ApprovalCard({
  api,
  sessionId,
  pending,
  startedBy,
  startedByHost,
}: ApprovalCardProps) {
  const isMobile = useIsMobile();
  // An app can call itself anything, so it is quoted unless the daemon recorded it as a recognised
  // one when it started the agent.
  const starterKind = startedByHost ?? "unknown";
  const [index, setIndex] = useState(0);
  const [inFlight, setInFlight] = useState<PermissionAnswerChoice | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const safeIndex = pending.length === 0 ? 0 : Math.min(index, pending.length - 1);
  const current = pending[safeIndex];

  useEffect(() => {
    setErrorMsg(null);
    setInFlight(null);
  }, [current?.id]);

  const diffInfo = useMemo(() => {
    if (current?.preview?.type !== "diff" || !current.preview.diff) return null;
    return diffStats(current.preview.diff);
  }, [current]);

  // ChatPane only mounts the card while something is pending.
  if (!current) return null;

  const hasAllowOnce = current.choices.includes("allow_once");
  const hasAllowKind = current.choices.includes("allow_kind");
  const hasDeny = current.choices.includes("deny");

  async function submitAnswer(choice: PermissionAnswerChoice) {
    if (!current || inFlight) return;
    setErrorMsg(null);
    setInFlight(choice);
    try {
      const snap = await api.answerSessionPermission(sessionId, current.id, choice);
      usePermissionsStore.getState().applySnapshot(snap);
    } catch (err) {
      // Another device answered first: the pushed snapshot removes the card.
      const isAlreadyAnswered = err instanceof ApiError && err.code === "PERMISSION_ALREADY_ANSWERED";
      if (!isAlreadyAnswered) setErrorMsg("Couldn't send your answer. Try again.");
    } finally {
      setInFlight(null);
    }
  }

  let subline: string | null = current.note;
  if (!subline) {
    if (current.preview?.type === "url") {
      subline = urlHost(current.preview.url);
    } else if (current.preview?.type === "diff" && diffInfo) {
      subline = `+${diffInfo.adds} −${diffInfo.dels}`;
    }
  }

  const allowOnceBtn = hasAllowOnce ? (
    <button
      type="button"
      className="btn"
      disabled={inFlight !== null}
      onClick={() => void submitAnswer("allow_once")}
    >
      {inFlight === "allow_once" ? "Allowing…" : "Allow once"}
    </button>
  ) : null;

  const allowKindBtn = hasAllowKind ? (
    <button
      type="button"
      className="btn"
      disabled={inFlight !== null}
      onClick={() => void submitAnswer("allow_kind")}
    >
      {inFlight === "allow_kind" ? "Allowing…" : allowKindLabel(current.kind)}
    </button>
  ) : null;

  const denyBtn = hasDeny ? (
    <button
      type="button"
      className="btn"
      disabled={inFlight !== null}
      onClick={() => void submitAnswer("deny")}
    >
      {inFlight === "deny" ? "Denying…" : "Deny"}
    </button>
  ) : null;

  return (
    <div
      className="perm-card"
      role="region"
      aria-label={approvalAriaLabel(current)}
      aria-live="polite"
      aria-busy={inFlight !== null}
    >
      <div className="perm-card__head">
        <StatusDot status="needs_approval" pr={null} />
        <KindIcon kind={current.kind} />
        <span className="perm-card__title">{approvalQuestion(current)}</span>
        {pending.length > 1 ? (
          <span className="perm-card__nav">
            <span>
              {safeIndex + 1} of {pending.length}
            </span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Previous request"
              disabled={safeIndex === 0}
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="Next request"
              disabled={safeIndex >= pending.length - 1}
              onClick={() => setIndex((i) => Math.min(pending.length - 1, i + 1))}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </span>
        ) : null}
      </div>

      {startedBy ? <div className="perm-card__sub">Started by {appDisplayName(startedBy, starterKind)}</div> : null}
      {subline ? <div className="perm-card__sub">{subline}</div> : null}

      {current.kind !== "switch_mode" && current.preview ? (
        <div className="perm-card__body">
          {current.preview.type === "command" ? (
            <pre className="perm-card__pre">{current.preview.command}</pre>
          ) : current.preview.type === "url" ? (
            <pre className="perm-card__pre">{current.preview.url}</pre>
          ) : current.preview.type === "path" ? (
            <pre className="perm-card__pre">{current.preview.path}</pre>
          ) : current.preview.type === "diff" ? (
            <div className="perm-card__diff">
              <div className="perm-card__diff-file">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {current.preview.path}
                </span>
              </div>
              {diffInfo?.lines.map((line, idx) => {
                const mod =
                  line.startsWith("+") && !line.startsWith("+++")
                    ? " perm-card__diff-line--add"
                    : line.startsWith("-") && !line.startsWith("---")
                      ? " perm-card__diff-line--del"
                      : "";
                return (
                  <div key={idx} className={`perm-card__diff-line${mod}`}>
                    {line || " "}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className={`perm-card__foot${isMobile ? " perm-card__foot--mobile" : ""}`}>
        {isMobile ? (
          <>
            {allowOnceBtn}
            {allowKindBtn}
            {denyBtn}
          </>
        ) : (
          <>
            {denyBtn}
            <span style={{ flex: 1 }} />
            {allowKindBtn}
            {allowOnceBtn}
          </>
        )}
      </div>

      {errorMsg ? (
        <div className="perm-card__error" role="alert">
          {errorMsg}
        </div>
      ) : null}
    </div>
  );
}
