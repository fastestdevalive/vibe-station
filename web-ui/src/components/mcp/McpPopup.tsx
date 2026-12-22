import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { McpStatus } from "@/api/types";
import { openExternal } from "@/lib/openExternal";
import { McpApprovalPrompt } from "./McpApprovalPrompt";
import { AddressBox, AppIcon } from "./parts";
import {
  appDisplayName,
  errorText,
  expiringInDays,
  isInUse,
  KIND_NAMES,
  movedLine,
  problemLine,
  shortAgo,
  startingLine,
  type ChipKind,
} from "./mcpLabels";
import { setMcpStatus, signInToTailscale, useMcpStore } from "./useMcp";

function Head({ dot, children }: { dot: "ok" | "warn" | "err" | "busy"; children: ReactNode }) {
  return (
    <div className="mcp-popup__head">
      <b>MCP server</b>
      <span>
        {dot === "busy" ? <span className="mcp-spinner" aria-hidden="true" /> : <span className={`mcp-dot mcp-dot--${dot}`} aria-hidden="true" />}
        {children}
      </span>
    </div>
  );
}

/** What the footer chip opens: the approval prompt when an app is waiting, else the server's status. */
export function McpPopup({
  api,
  status,
  kind,
  canManage,
  nowMs,
  onClose,
}: {
  api: ApiInstance;
  status: McpStatus;
  kind: ChipKind;
  canManage: boolean;
  nowMs: number;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const loginUrl = useMcpStore((s) => s.loginUrl);

  if (kind === "ask") {
    const request = status.pending[0]!;
    return (
      <div className="mcp-popup mcp-popup--ask" role="dialog" aria-label="Approve an app">
        <McpApprovalPrompt key={request.id} api={api} request={request} count={status.pending.length} />
      </div>
    );
  }

  const address = status.publicUrl ?? `${status.localUrl}/mcp`;
  const code = status.problem?.code;

  function fix(label: string, call: () => Promise<McpStatus | void>) {
    return (
      <div className="mcp-actions">
        <button
          type="button"
          className="btn btn--secondary mcp-btn-sm"
          onClick={() => {
            setError(null);
            call().then(
              (next) => next && setMcpStatus(next),
              (err) => setError(errorText(err, "That didn't work. Try again.")),
            );
          }}
        >
          {label}
        </button>
      </div>
    );
  }

  function content() {
    if (kind === "down") {
      return (
        <>
          <Head dot="err">Offline</Head>
          <div className="mcp-popup__body">
            <p>{problemLine(status, nowMs)}</p>
            {!canManage || code === "token_rejected" ? null : code === "signed_out" ? (
              fix("Sign in again", () => signInToTailscale(api))
            ) : (
              fix("Retry", () => api.retryMcp({}))
            )}
          </div>
        </>
      );
    }
    if (kind === "moved") {
      return (
        <>
          <Head dot="warn">New address</Head>
          <div className="mcp-popup__body">
            <p>{movedLine(status)}</p>
            <AddressBox url={address} />
          </div>
        </>
      );
    }
    if (kind === "start") {
      return (
        <>
          <Head dot="busy">Starting</Head>
          <div className="mcp-popup__body">
            <p>{startingLine(status).title.replace("…", ".")} {status.kind === "tailscale" ? "The first time can take up to 10 minutes." : ""}</p>
          </div>
        </>
      );
    }
    if (kind === "setup") {
      return (
        <>
          <Head dot="warn">Setup needed</Head>
          <div className="mcp-popup__body">
            <p>{problemLine(status, nowMs)}</p>
            {!canManage ? null : code === "needs_sign_in" ? (
              fix("Sign in to Tailscale", () => signInToTailscale(api))
            ) : code === "signing_in" ? (
              fix("Open the page again", async () => (loginUrl ? openExternal(loginUrl) : signInToTailscale(api)))
            ) : status.problem?.adminUrl ? (
              fix("Open admin console", async () => openExternal(status.problem!.adminUrl!))
            ) : null}
          </div>
        </>
      );
    }
    return (
      <>
        <Head dot="ok">On · {KIND_NAMES[status.kind]}</Head>
        <div className="mcp-popup__body">
          <AddressBox url={address} />
          {status.apps.length === 0 ? (
            <p>
              No apps connected yet.{" "}
              {status.kind === "local"
                ? "Add this address to an app on this computer, such as Claude Code."
                : "Add this address to Claude or Gemini."}
            </p>
          ) : null}
        </div>
        {status.apps.length > 0 ? (
          <ul className="mcp-popup__apps">
            {status.apps.map((app) => (
              <li key={app.clientId}>
                <AppIcon name={app.name} redirectHost={app.redirectHost} hostKind={app.hostKind} />
                <span className="mcp-popup__name">{appDisplayName(app.name, app.hostKind)}</span>
                {expiringInDays(app, nowMs) !== null ? (
                  <span className="mcp-warn">Access ends in {expiringInDays(app, nowMs)}d</span>
                ) : (
                  <span>
                    {isInUse(app, nowMs) ? "In use now" : app.lastUsedAt > app.createdAt ? shortAgo(app.lastUsedAt, nowMs) : "Not used yet"}
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </>
    );
  }

  return (
    <div className="mcp-popup" role="dialog" aria-label="MCP server">
      {content()}
      {error ? <div className="mcp-error mcp-popup__error" role="alert">{error}</div> : null}
      <button
        type="button"
        className="mcp-popup__foot"
        onClick={() => {
          onClose();
          navigate("/settings/remote-access");
        }}
      >
        MCP settings
      </button>
    </div>
  );
}
