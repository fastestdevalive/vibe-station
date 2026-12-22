import type {
  McpAccess,
  McpAddressKind,
  McpApp,
  McpEnableBody,
  McpPendingRequest,
  McpProblemCode,
  McpRetryBody,
  McpSignInResult,
  McpState,
  McpStatus,
  McpStatusResponse,
  WSEvent,
} from "./types";
import { ApiError } from "./errors";

/**
 * Scriptable in-memory MCP server for mock mode. Pick a state with `?mcp=<name>` in the URL, or call
 * `window.__vstMockMcp.set("<name>")` in the browser console. Default: off.
 */
export const MOCK_MCP_SCENARIOS = [
  "off", "starting", "on", "connected", "use", "expiring", "waiting", "approval", "approval_unknown", "approval_local",
  "moved", "down", "cfdown", "sign", "signing", "machine_auth", "funnel", "https", "nocf", "cfold", "expired", "token",
  "unreachable", "unreachable_custom", "port", "helper", "internal", "own", "cf", "custom", "local", "remote",
  "agentask",
] as const;
export type MockMcpScenario = (typeof MOCK_MCP_SCENARIOS)[number];

const PORT = 7621;
const LOCAL = `http://127.0.0.1:${PORT}`;
const TS = "https://studio-mac-mcp.tail4c2e.ts.net/mcp";
const C1 = "https://amber-field-quiet-lake.trycloudflare.com/mcp";
const C2 = "https://north-paper-sunny-gate.trycloudflare.com/mcp";
const OWN = "https://mcp.example.com/mcp";
const DAY = 86_400;

const now = () => Math.floor(Date.now() / 1000);

function app(partial: Partial<McpApp> & Pick<McpApp, "clientId" | "name" | "redirectHost">): McpApp {
  const t = now();
  return {
    hostKind: "known",
    access: "control_ask",
    createdAt: t - 10 * DAY,
    lastUsedAt: t - 130,
    expiresAt: t + 29 * DAY,
    hasOldAddress: false,
    waitingAgents: [],
    ...partial,
  };
}

const claude = (p: Partial<McpApp> = {}) => app({ clientId: "c-claude", name: "Claude", redirectHost: "claude.ai", ...p });
const gemini = (p: Partial<McpApp> = {}) =>
  app({ clientId: "c-gemini", name: "Gemini", redirectHost: "gemini.google.com", access: "read", lastUsedAt: now() - DAY, ...p });

function request(partial: Partial<McpPendingRequest> = {}): McpPendingRequest {
  return {
    id: "req-1",
    clientName: "Claude",
    redirectHost: "claude.ai",
    hostKind: "known",
    code: "KX4-92M",
    preselect: "control_ask",
    createdAt: now(),
    expiresAt: now() + 300,
    ...partial,
  };
}

function base(partial: Partial<McpStatus> = {}): McpStatus {
  return {
    state: "off",
    kind: "tailscale",
    localUrl: LOCAL,
    port: PORT,
    tokenSaved: false,
    deviceName: "studio-mac-mcp",
    addressChanged: false,
    apps: [],
    pending: [],
    ...partial,
  };
}

const on = (p: Partial<McpStatus> = {}) => base({ state: "on", publicUrl: TS, lastReachedAt: now() - 60, ...p });

function problem(state: McpState, code: McpProblemCode, message: string, p: Partial<McpStatus> = {}): McpStatus {
  return base({ state, problem: { code, message, since: now() - 180 }, ...p });
}

export function mockMcpStatus(scenario: MockMcpScenario): McpStatus {
  const own = { kind: "cloudflare_named" as McpAddressKind, publicUrl: OWN, hostname: "mcp.example.com", tokenSaved: true };
  const cf = { kind: "cloudflare_quick" as McpAddressKind, publicUrl: C1 };
  const cust = { kind: "custom" as McpAddressKind, publicUrl: "https://agents.example.net/mcp", customUrl: "https://agents.example.net" };
  const hint = {
    action: null,
    title: null,
    why: "This address option needs cloudflared.",
    commands: [{ os: "macos" as const, command: "brew install cloudflared" }],
    docsUrl: null,
  };
  switch (scenario) {
    case "off": return base();
    case "starting": return base({ state: "starting" });
    case "on": return on();
    case "connected": return on({ apps: [claude(), gemini()] });
    case "use": return on({ apps: [claude({ lastUsedAt: now() }), gemini()] });
    case "expiring": return on({ apps: [claude(), gemini({ createdAt: now() - 40 * DAY, lastUsedAt: now() - 25 * DAY, expiresAt: now() + 5 * DAY })] });
    case "waiting":
      return on({ apps: [claude({ waitingAgents: [{ sessionId: "sess-agent2" }] })] });
    case "approval": return on({ pending: [request()] });
    case "approval_unknown":
      return on({
        pending: [
          request({ clientName: "Claude Helper", redirectHost: "helper.example.dev", hostKind: "unknown", code: "7QD-M3X", preselect: "read" }),
          request({ id: "req-2" }),
        ],
      });
    case "approval_local":
      return on({ pending: [request({ clientName: "Claude Code", redirectHost: "localhost", hostKind: "local" })] });
    case "moved": return on({ ...cf, publicUrl: C2, addressChanged: true, apps: [claude({ hasOldAddress: true }), gemini({ hasOldAddress: true })] });
    case "down":
      return problem("down", "disconnected", "Tailscale disconnected 3 minutes ago. Your apps can't reach this computer.", {
        publicUrl: TS,
        apps: [claude(), gemini()],
      });
    case "cfdown": return problem("down", "tunnel_stopped", "The Cloudflare tunnel stopped. vibe-station keeps trying.", cf);
    case "sign": return problem("setup", "needs_sign_in", "Sign in to Tailscale to give MCP its own address.");
    case "signing": return problem("setup", "signing_in", "Waiting for you to sign in…");
    case "machine_auth": {
      const s = problem("setup", "needs_machine_auth", "Waiting for an admin to approve this device.");
      s.problem!.adminUrl = "https://login.tailscale.com/admin/machines";
      return s;
    }
    case "funnel": {
      const s = problem("setup", "funnel_not_allowed", "Your Tailscale network doesn't allow public addresses yet.");
      s.problem!.adminUrl = "https://login.tailscale.com/admin/acls";
      return s;
    }
    case "https": {
      const s = problem("setup", "https_not_enabled", "Your Tailscale network doesn't have HTTPS certificates turned on yet.");
      s.problem!.adminUrl = "https://login.tailscale.com/admin/dns";
      return s;
    }
    case "nocf":
      return problem("setup", "cloudflared_missing", "cloudflared isn't installed on this machine.", {
        kind: "cloudflare_quick",
        installHint: hint,
        hostOs: "macos",
      });
    case "cfold":
      return problem("setup", "cloudflared_outdated", "Update cloudflared.", {
        ...own,
        publicUrl: undefined,
        installHint: { ...hint, commands: [{ os: "macos", command: "brew upgrade cloudflared" }] },
        hostOs: "macos",
      });
    case "expired":
      return problem("down", "signed_out", "Tailscale signed studio-mac-mcp out. Your apps can't reach this computer.", {
        publicUrl: TS,
        apps: [claude(), gemini()],
      });
    case "token": return problem("error", "token_rejected", "Cloudflare didn't accept the tunnel token.", own);
    case "unreachable": return problem("error", "unreachable", "The address isn't answering yet.", own);
    case "unreachable_custom": return problem("error", "unreachable", "The address isn't answering yet.", cust);
    case "port":
      return problem("error", "port_in_use", `Port ${PORT} is used by another program, so MCP can't start.`, {
        ...own,
        nextFreePort: PORT + 1,
      });
    case "helper": return problem("error", "helper_missing", "The Tailscale helper is missing. Reinstall vibe-station.");
    case "internal": return problem("error", "internal", "The MCP server stopped: it couldn't write its state file.");
    case "own": return on({ ...own, apps: [claude()] });
    case "cf": return on({ ...cf, apps: [claude()] });
    case "custom": return on({ ...cust, apps: [claude()] });
    case "local": return on({ kind: "local", publicUrl: `${LOCAL}/mcp`, apps: [] });
    case "remote": return on({ apps: [claude(), gemini()] });
    case "agentask": return on({ apps: [claude({ waitingAgents: [{ sessionId: "sess-agent2" }] })] });
  }
}

/** The `?mcp=` scenario of the current page, if it names a known one. */
export function mockMcpScenarioFromUrl(): MockMcpScenario | null {
  if (typeof location === "undefined") return null;
  const v = new URLSearchParams(location.search).get("mcp");
  return MOCK_MCP_SCENARIOS.find((s) => s === v) ?? null;
}

export function createMockMcp(emit: (ev: WSEvent) => void) {
  const initial = mockMcpScenarioFromUrl() ?? "off";
  let status = mockMcpStatus(initial);
  let canManage = initial !== "remote";

  function push(next: McpStatus): McpStatus {
    status = next;
    emit({ type: "mcp:changed", status: structuredClone(status) });
    return structuredClone(status);
  }
  function manage(): void {
    if (!canManage) throw new ApiError(JSON.stringify({ error: "Change this from localhost on the host machine" }), 403);
  }
  function starting(kind: McpAddressKind, body?: McpEnableBody): McpStatus {
    const next = base({
      state: "starting",
      kind,
      apps: status.apps,
      tokenSaved: status.tokenSaved || !!body?.tunnelToken,
      hostname: body?.hostname ?? status.hostname,
      customUrl: body?.customUrl ?? status.customUrl,
    });
    setTimeout(() => {
      if (status !== next) return;
      const url =
        kind === "cloudflare_named" ? `https://${next.hostname}/mcp`
        : kind === "custom" ? `${next.customUrl}/mcp`
        : kind === "cloudflare_quick" ? C1
        : kind === "local" ? `${LOCAL}/mcp`
        : TS;
      push({ ...next, state: "on", publicUrl: url, lastReachedAt: now() });
    }, 1500);
    return push(next);
  }
  function pendingOrThrow(id: string): McpPendingRequest {
    const req = status.pending.find((p) => p.id === id);
    if (!req) throw new ApiError(JSON.stringify({ error: "That request is gone" }), 404);
    return req;
  }

  const api = {
    async getMcp(): Promise<McpStatusResponse> {
      return { status: structuredClone(status), canManage };
    },
    async enableMcp(body: McpEnableBody): Promise<McpStatus> {
      manage();
      return starting(body.kind, body);
    },
    async disableMcp(): Promise<McpStatus> {
      manage();
      return push(base({ kind: status.kind, hostname: status.hostname, customUrl: status.customUrl, tokenSaved: status.tokenSaved }));
    },
    async retryMcp(body: McpRetryBody = {}): Promise<McpStatus> {
      manage();
      if (body.port) status = { ...status, port: body.port, localUrl: `http://127.0.0.1:${body.port}` };
      return starting(status.kind);
    },
    async mcpSignIn(): Promise<McpSignInResult> {
      manage();
      push({ ...status, state: "setup", problem: { code: "signing_in", message: "Waiting for you to sign in…", since: now() } });
      return { loginUrl: "https://login.tailscale.com/a/mock" };
    },
    async approveMcpRequest(id: string, access: McpAccess): Promise<McpStatus> {
      const req = pendingOrThrow(id);
      return push({
        ...status,
        pending: status.pending.filter((p) => p.id !== id),
        apps: [
          ...status.apps,
          app({ clientId: `c-${id}`, name: req.clientName, redirectHost: req.redirectHost, hostKind: req.hostKind, access, createdAt: now(), lastUsedAt: now() - 0 }),
        ],
      });
    },
    async denyMcpRequest(id: string): Promise<McpStatus> {
      pendingOrThrow(id);
      return push({ ...status, pending: status.pending.filter((p) => p.id !== id) });
    },
    async setMcpAccess(clientId: string, access: McpAccess): Promise<McpStatus> {
      return push({ ...status, apps: status.apps.map((a) => (a.clientId === clientId ? { ...a, access } : a)) });
    },
    async removeMcpApp(clientId: string): Promise<McpStatus> {
      return push({ ...status, apps: status.apps.filter((a) => a.clientId !== clientId) });
    },
    /** Test/dev hook: jump to a scripted state and push it. */
    mockSetMcp(scenario: MockMcpScenario): void {
      canManage = scenario !== "remote";
      push(mockMcpStatus(scenario));
    },
  };

  if (typeof window !== "undefined") {
    (window as unknown as { __vstMockMcp?: unknown }).__vstMockMcp = { set: api.mockSetMcp };
  }
  return api;
}
