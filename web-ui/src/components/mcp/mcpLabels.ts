import { ApiError } from "@/api/errors";
import type { McpAccess, McpAddressKind, McpApp, McpStatus } from "@/api/types";

export const ACCESS_OPTIONS: { value: McpAccess; label: string; description: string }[] = [
  { value: "read", label: "Read only", description: "See projects, Vibes, agents and their replies." },
  { value: "control_ask", label: "Control, agents ask", description: "Also start and message agents. They ask you before acting." },
  { value: "full", label: "Full control", description: "Also use agents that act without asking." },
];

export function accessLabel(access: McpAccess): string {
  return ACCESS_OPTIONS.find((o) => o.value === access)!.label;
}

/** The MCP server's own port; another one is only ever picked by the user. */
export const DEFAULT_PORT = 7621;

export const FULL_WARNING = "Code can run on this computer without asking you.";

export const GUIDES = {
  claude: "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
  gemini: "https://support.google.com/gemini/answer/17209137",
  cloudflare: "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/",
  claudeCode: "https://code.claude.com/docs/en/mcp",
};

export const KIND_NAMES: Record<McpAddressKind, string> = {
  tailscale: "Tailscale",
  cloudflare_named: "Your Cloudflare domain",
  cloudflare_quick: "Cloudflare quick tunnel",
  custom: "Custom address",
  local: "This computer only",
};

/** An app can call itself anything, so an unrecognised one is shown in quotes. */
export function appDisplayName(name: string, hostKind: McpApp["hostKind"]): string {
  return hostKind === "unknown" ? `“${name}”` : name;
}

function minutesAgo(at: number, nowMs: number): number {
  return Math.floor((nowMs / 1000 - at) / 60);
}

/** "2m ago", "3h ago", "yesterday", "25d ago". Times are unix seconds. */
export function shortAgo(at: number, nowMs: number): string {
  const mins = minutesAgo(at, nowMs);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return days === 1 ? "yesterday" : `${days}d ago`;
}

function longAgo(at: number, nowMs: number): string {
  const mins = minutesAgo(at, nowMs);
  if (mins < 1) return "just now";
  if (mins === 1) return "a minute ago";
  if (mins < 60) return `${mins} minutes ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs === 1 ? "an hour ago" : `${hrs} hours ago`;
  const days = Math.floor(hrs / 24);
  return days === 1 ? "a day ago" : `${days} days ago`;
}

export const IN_USE_MS = 10_000;

/** Used within the last 10 s. `lastUsedAt === createdAt` means never used. */
export function isInUse(app: McpApp, nowMs: number): boolean {
  return app.lastUsedAt > app.createdAt && nowMs - app.lastUsedAt * 1000 < IN_USE_MS;
}

/** The second line of a Connected apps row (without the "needs you" link). */
export function appSubline(app: McpApp, status: McpStatus, nowMs: number): string {
  if (app.hasOldAddress) return "Has the old address";
  if (isInUse(app, nowMs)) return "In use now";
  const used = app.lastUsedAt > app.createdAt ? `Last used ${shortAgo(app.lastUsedAt, nowMs)}` : "Not used yet";
  const days = expiringInDays(app, nowMs);
  return days === null ? used : `${used} · access ends in ${days}d`;
}

/** Days of access left, only in the last 7. */
export function expiringInDays(app: McpApp, nowMs: number): number | null {
  const days = Math.ceil((app.expiresAt - nowMs / 1000) / 86_400);
  return days <= 7 ? Math.max(days, 0) : null;
}

/** Drops approval requests that ran out, in case the push that removes them was missed. */
export function withoutExpired(status: McpStatus, nowMs: number): McpStatus {
  const pending = status.pending.filter((p) => p.expiresAt * 1000 + 5_000 > nowMs);
  return pending.length === status.pending.length ? status : { ...status, pending };
}

export function onLine(status: McpStatus, nowMs: number): string {
  switch (status.kind) {
    case "tailscale":
      return "On · Tailscale · this address stays the same";
    case "cloudflare_named":
      return "On · Your Cloudflare domain · this address stays the same";
    case "cloudflare_quick":
      return "On · Cloudflare quick tunnel · address lasts until the next restart";
    case "custom":
      return status.lastReachedAt ? `On · Custom address · reached ${longAgo(status.lastReachedAt, nowMs)}` : "On · Custom address";
    case "local":
      return "On · This computer only";
  }
}

export function startingLine(status: McpStatus): { title: string; detail: string } {
  const later = "You can leave this page; the footer shows when it is ready.";
  switch (status.kind) {
    case "tailscale":
      return { title: "Getting an address from Tailscale…", detail: `The first time can take up to 10 minutes. ${later}` };
    case "cloudflare_named":
    case "cloudflare_quick":
      return { title: "Getting an address from Cloudflare…", detail: later };
    case "custom":
      return { title: "Checking your address…", detail: later };
    case "local":
      return { title: "Starting…", detail: later };
  }
}

export function movedLine(status: McpStatus): string {
  const tail = 'Apps marked "Has the old address" can\'t connect until you add the new one.';
  return status.kind === "cloudflare_quick"
    ? `Cloudflare restarted and gave a new address. ${tail}`
    : `The address changed. ${tail}`;
}

/** One sentence for what is wrong, shared by the card and the popup. */
export function problemLine(status: McpStatus, nowMs: number): string {
  const p = status.problem;
  switch (p?.code) {
    case "disconnected": {
      const who = status.kind === "tailscale" ? "Tailscale" : status.kind === "custom" ? "The address" : "Cloudflare";
      return `${who} disconnected ${longAgo(p.since, nowMs)}. Your apps can't reach this computer.`;
    }
    case "tunnel_stopped":
      return "The Cloudflare tunnel stopped. vibe-station keeps trying.";
    case "signed_out":
      return `Tailscale signed ${status.deviceName} out. Your apps can't reach this computer.`;
    case "token_rejected":
      return "Cloudflare didn't accept the tunnel token.";
    case "port_in_use":
      return `Port ${status.port} is used by another program, so MCP can't start.`;
    case "helper_missing":
      return "The Tailscale helper is missing. Reinstall vibe-station.";
    case "unreachable":
      return status.kind === "custom"
        ? `${status.customUrl} doesn't reach vibe-station.`
        : "The address isn't answering yet. vibe-station keeps checking.";
    case "funnel_not_allowed":
      return "Your Tailscale network doesn't allow public addresses yet.";
    case "https_not_enabled":
      return "Your Tailscale network doesn't have HTTPS certificates turned on yet.";
    case "needs_sign_in":
      return "Sign in to Tailscale to give MCP its own address.";
    case "signing_in":
      return "Waiting for you to sign in…";
    case "needs_machine_auth":
      return `Waiting for an admin to approve ${status.deviceName}.`;
    case "cloudflared_missing":
      return "cloudflared isn't installed on this machine.";
    case "cloudflared_outdated":
      return "Update cloudflared. The installed version is too old.";
    default:
      return p?.message || "The MCP server isn't running.";
  }
}

export type ChipKind = "ask" | "down" | "moved" | "start" | "setup" | "use" | "on";

/** First match wins; `null` hides the chip (MCP off). */
export function chipKind(status: McpStatus | null, nowMs: number): ChipKind | null {
  if (!status || status.state === "off") return null;
  if (status.pending.length > 0) return "ask";
  if (status.state === "down" || status.state === "error") return "down";
  if (status.addressChanged) return "moved";
  if (status.state === "starting") return "start";
  if (status.state === "setup") return "setup";
  if (status.apps.some((a) => isInUse(a, nowMs))) return "use";
  return "on";
}

/** The human message of a daemon error (`{"error":"…"}`), else `fallback`. */
export function errorText(err: unknown, fallback: string): string {
  if (!(err instanceof ApiError)) return fallback;
  try {
    const body = JSON.parse(err.message) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    // not JSON
  }
  return fallback;
}
