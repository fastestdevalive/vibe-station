import { useState } from "react";
import type { ApiInstance } from "@/api";
import type { McpRetryBody, McpStatus } from "@/api/types";
import { DoctorHintBlock } from "@/components/doctor/DoctorHintBlock";
import { openExternal } from "@/lib/openExternal";
import { McpAddressPicker } from "./McpAddressPicker";
import { McpApps } from "./McpApps";
import { McpConnect } from "./McpConnect";
import { AddressBox, GuideLink, StatusLine } from "./parts";
import { DEFAULT_PORT, errorText, GUIDES, movedLine, onLine, problemLine, startingLine } from "./mcpLabels";
import { setMcpStatus, signInToTailscale, useMcpStore } from "./useMcp";

const AWAKE = "Works while this computer is awake and vibe-station is running.";

function Guides({ text = "Add this address as a custom connector" }: { text?: string }) {
  return (
    <div className="mcp-guides-row">
      <p>{text}</p>
      <span className="mcp-guides">
        <GuideLink href={GUIDES.claude}>Claude guide</GuideLink>
        <GuideLink href={GUIDES.gemini}>Gemini guide</GuideLink>
      </span>
    </div>
  );
}

function LocalGuide({ text }: { text: string }) {
  return (
    <div className="mcp-guides-row">
      <p>{text}</p>
      <span className="mcp-guides">
        <GuideLink href={GUIDES.claudeCode}>Claude Code guide</GuideLink>
      </span>
    </div>
  );
}

/** The MCP card in Settings > Remote Access: one layout per server state (design `#p-mcp`). */
export function McpStatusCard({
  api,
  status,
  canManage,
  nowMs,
}: {
  api: ApiInstance;
  status: McpStatus;
  canManage: boolean;
  nowMs: number;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const loginUrl = useMcpStore((s) => s.loginUrl);

  async function run(call: () => Promise<McpStatus | void>) {
    setBusy(true);
    setError(null);
    try {
      const next = await call();
      if (next) setMcpStatus(next);
    } catch (err) {
      setError(errorText(err, "That didn't work. Try again."));
    } finally {
      setBusy(false);
    }
  }
  const turnOff = () => void run(() => api.disableMcp());
  const retry = (body: McpRetryBody = {}) => void run(() => api.retryMcp(body));
  const signIn = () => void run(() => signInToTailscale(api));

  function btn(label: string, onClick: () => void, variant: "primary" | "secondary" | "link" = "secondary") {
    return (
      <button
        type="button"
        className={variant === "link" ? "mcp-ghost mcp-actions__left" : `btn btn--${variant}`}
        disabled={busy}
        onClick={onClick}
      >
        {label}
      </button>
    );
  }
  const actions = (...buttons: React.ReactNode[]) =>
    canManage ? (
      <div className="mcp-actions">
        {buttons.map((b, i) => (
          <span key={i} style={{ display: "contents" }}>
            {b}
          </span>
        ))}
      </div>
    ) : (
      <StatusLine tone="info">Change this from localhost on the host machine</StatusLine>
    );

  const apps = <McpApps api={api} status={status} nowMs={nowMs} />;
  const address = status.publicUrl ?? `${status.localUrl}/mcp`;
  const connect = canManage ? <McpConnect api={api} /> : null;
  const code = status.problem?.code;
  const line = problemLine(status, nowMs);

  function body() {
    if (status.state === "off") {
      if (!canManage) {
        return (
          <>
            <StatusLine tone="info">MCP server is off</StatusLine>
            {actions()}
          </>
        );
      }
      return (
        <>
          <h4>Where can apps reach it?</h4>
          <McpAddressPicker
            status={status}
            busy={busy}
            onChoose={() => setError(null)}
            onTurnOn={(b) => void run(() => api.enableMcp(b))}
          />
        </>
      );
    }

    if (status.state === "starting") {
      const s = startingLine(status);
      return (
        <>
          <StatusLine tone="busy">{s.title}</StatusLine>
          <p>{s.detail}</p>
          {actions(btn("Cancel", turnOff))}
        </>
      );
    }

    if (status.state === "on") {
      if (status.addressChanged) {
        return (
          <>
            <StatusLine tone="warn">{movedLine(status)}</StatusLine>
            <AddressBox url={address} />
            {status.kind === "local" ? (
              <LocalGuide text="Remove the old address from your apps, then add this one" />
            ) : (
              <Guides text="Remove the old connector, then add this address" />
            )}
            {apps}
            {connect}
            {actions(
              status.kind === "cloudflare_quick"
                ? btn("Use Tailscale instead", () => void run(async () => {
                    await api.disableMcp();
                    return api.enableMcp({ kind: "tailscale" });
                  }), "link")
                : null,
              btn("Turn off", turnOff),
            )}
          </>
        );
      }
      const local = status.kind === "local";
      return (
        <>
          <StatusLine tone="ok">{onLine(status, nowMs)}</StatusLine>
          <AddressBox url={address} />
          {local ? <LocalGuide text="Claude on the web and Gemini can't reach this address" /> : <Guides />}
          {apps}
          {connect}
          <p>{local ? "Works while vibe-station is running." : AWAKE}</p>
          {actions(btn("Turn off", turnOff))}
        </>
      );
    }

    switch (code) {
      case "needs_sign_in":
        return (
          <>
            <StatusLine tone="info">{line}</StatusLine>
            <p>
              This adds a device called <b>{status.deviceName}</b> to your Tailscale network. Phone access and its address do
              not change.
            </p>
            {actions(btn("Choose another way", turnOff, "link"), btn("Cancel", turnOff), btn("Sign in to Tailscale", signIn, "primary"))}
          </>
        );
      case "needs_machine_auth":
        return (
          <>
            <StatusLine tone="busy">{line}</StatusLine>
            <p>
              You're signed in. Your network checks new devices, so <b>{status.deviceName}</b> has to be approved in the
              Tailscale admin console.
            </p>
            {actions(
              btn("Cancel", turnOff),
              btn("Re-check", () => retry()),
              status.problem?.adminUrl
                ? btn("Open admin console", () => openExternal(status.problem!.adminUrl!), "primary")
                : null,
            )}
          </>
        );
      case "signing_in":
        return (
          <>
            <StatusLine tone="busy">{line}</StatusLine>
            <p>
              Finish in the browser. If your network checks new devices, an admin also has to approve <b>{status.deviceName}</b>.
            </p>
            {canManage && loginUrl ? (
              <p>
                Nothing opened?{" "}
                <a
                  className="mcp-link"
                  href={loginUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => {
                    e.preventDefault();
                    openExternal(loginUrl);
                  }}
                >
                  Open the sign-in page
                </a>
              </p>
            ) : null}
            {actions(btn("Cancel", turnOff), btn("Open the page again", () => (loginUrl ? openExternal(loginUrl) : signIn())))}
          </>
        );
      case "funnel_not_allowed":
      case "https_not_enabled":
        return (
          <>
            <StatusLine tone="warn">{line}</StatusLine>
            <p>
              {code === "funnel_not_allowed" ? "Turn on Funnel" : "Turn on HTTPS certificates"} in the Tailscale admin console.
              You only do this once. If someone else manages your network, ask them.
            </p>
            {actions(
              btn("Choose another way", turnOff, "link"),
              btn("Re-check", () => retry()),
              status.problem?.adminUrl
                ? btn("Open admin console", () => openExternal(status.problem!.adminUrl!))
                : null,
            )}
          </>
        );
      case "cloudflared_missing":
      case "cloudflared_outdated":
        return (
          <>
            <StatusLine tone={code === "cloudflared_missing" ? "info" : "warn"}>{line}</StatusLine>
            {status.installHint ? (
              <DoctorHintBlock hint={status.installHint} hostOs={status.hostOs ?? "linux"} />
            ) : null}
            {actions(btn("Choose another way", turnOff, "link"), btn("Re-check", () => retry()))}
          </>
        );
      case "signed_out":
        return (
          <>
            <StatusLine tone="warn">{line}</StatusLine>
            <p>Sign in again to bring it back. The address stays the same.</p>
            {apps}
            {actions(btn("Turn off", turnOff), btn("Sign in again", signIn, "primary"))}
          </>
        );
      case "disconnected":
      case "tunnel_stopped": {
        return (
          <>
            <StatusLine tone="error">{line}</StatusLine>
            {status.publicUrl ? <AddressBox url={status.publicUrl} dim /> : null}
            <p>
              {code === "tunnel_stopped"
                ? "Reconnecting or Retry gets a new address, so you will need to add it to your apps again."
                : status.kind === "cloudflare_quick"
                  ? "Retry gets a new address, so you will need to add it to your apps again."
                  : "The address will be the same once it reconnects."}
            </p>
            {apps}
            {actions(btn("Turn off", turnOff), btn("Retry", () => retry(), "primary"))}
          </>
        );
      }
      case "token_rejected":
        return (
          <>
            <StatusLine tone="error">{line}</StatusLine>
            {canManage ? (
              <div className="mcp-field">
                <label htmlFor="mcp-new-token">Tunnel token</label>
                <input
                  id="mcp-new-token"
                  className="input"
                  type="password"
                  value={token}
                  placeholder="Paste a new one from Cloudflare"
                  autoComplete="off"
                  onChange={(e) => setToken(e.target.value)}
                />
              </div>
            ) : null}
            <p>The address stays the same. Your apps don't need to change.</p>
            {actions(
              btn("Turn off", turnOff),
              btn("Try again", () => {
                if (!token.trim()) return setError("Paste a tunnel token first.");
                retry({ tunnelToken: token.trim() });
              }, "primary"),
            )}
          </>
        );
      case "unreachable":
        return (
          <>
            <StatusLine tone="warn">{line}</StatusLine>
            {status.kind === "custom" || status.kind === "cloudflare_named" ? (
              <div className="mcp-field">
                <span>Point it at</span>
                <AddressBox url={status.localUrl} />
              </div>
            ) : null}
            {status.kind === "custom" ? <p>MCP is running on this computer, but apps can't reach it from outside yet.</p> : null}
            {actions(btn("Turn off", turnOff), btn("Check again", () => retry()))}
          </>
        );
      case "port_in_use": {
        const elsewhere =
          status.kind === "cloudflare_named"
            ? " You then need to change it in Cloudflare too."
            : status.kind === "custom"
              ? " You then need to change it in your tunnel or proxy too."
              : "";
        return (
          <>
            <StatusLine tone="error">{line}</StatusLine>
            <p>Close that program and retry, or use another port.{elsewhere}</p>
            {actions(
              btn("Turn off", turnOff),
              status.port !== DEFAULT_PORT
                ? btn(`Use port ${DEFAULT_PORT}`, () => retry({ port: DEFAULT_PORT }))
                : null,
              status.nextFreePort ? btn(`Use port ${status.nextFreePort}`, () => retry({ port: status.nextFreePort })) : null,
              btn("Retry", () => retry(), "primary"),
            )}
          </>
        );
      }
      default:
        return (
          <>
            <StatusLine tone="error">{line}</StatusLine>
            {actions(btn("Turn off", turnOff), btn("Retry", () => retry(), "primary"))}
          </>
        );
    }
  }

  return (
    <div className="mcp-card">
      {body()}
      {error ? <div className="mcp-error" role="alert">{error}</div> : null}
    </div>
  );
}
