import { useEffect } from "react";
import { create } from "zustand";
import type { StoreApi, UseBoundStore } from "zustand";
import { api } from "@/api";
import { ApiError } from "@/api/errors";
import type { ApiInstance } from "@/api";
import type { McpAccess, McpConnectCode, McpStatus } from "@/api/types";
import { openExternal } from "@/lib/openExternal";

type ConnectCode = McpConnectCode & {
  access: McpAccess;
  /** The apps connected when it was created: a new one means it was used. */
  known: ReadonlySet<string>;
};

/** A reconnect keeps its client id but gets a new `createdAt`. */
const grantKeys = (status: McpStatus | null) => (status?.apps ?? []).map((a) => `${a.clientId}:${a.createdAt}`);

interface McpStoreState {
  status: McpStatus | null;
  /** Whether this viewer may turn MCP on/off, sign in or retry (the daemon says). */
  canManage: boolean;
  error: string | null;
  /** The footer popup. Lives here so it survives the footer unmounting. */
  popupOpen: boolean;
  /** The code this window created, until it is used, cancelled or expired. Never persisted. */
  connect: ConnectCode | null;
  /** The current sign-in page, so "Open the page again" can open it inside the click. */
  loginUrl: string | null;
}

const EMPTY: McpStoreState = {
  status: null,
  canManage: false,
  error: null,
  popupOpen: false,
  connect: null,
  loginUrl: null,
};

export const useMcpStore: UseBoundStore<StoreApi<McpStoreState>> = create<McpStoreState>(() => EMPTY);

/** Boot singleton, as in useLimits.ts: one GET seed and one `mcp:changed` + `ws:open` subscription. */
let booted = false;
let bootOff: (() => void) | null = null;

/** The only way a status enters the store. A sign-in page dies with the sign-in that made it. */
function applyStatus(status: McpStatus, more: Partial<McpStoreState> = {}): void {
  useMcpStore.setState((prev) => ({
    ...more,
    status,
    error: null,
    connect: prev.connect && (status.state === "off" || grantKeys(status).some((k) => !prev.connect!.known.has(k))) ? null : prev.connect,
    loginUrl: isSigningIn(prev.status) && !isSigningIn(status) ? null : prev.loginUrl,
  }));
}

function isSigningIn(status: McpStatus | null): boolean {
  const code = status?.problem?.code;
  return code === "signing_in" || code === "needs_machine_auth";
}

export async function refetchMcp(): Promise<void> {
  try {
    const { status, canManage } = await api.getMcp();
    applyStatus(status, { canManage });
  } catch (err) {
    // An older daemon has no /mcp: show nothing rather than an error.
    const missing = err instanceof ApiError && err.status === 404;
    useMcpStore.setState({ error: missing ? null : "Couldn't load the MCP server's status." });
  }
}

function boot(): void {
  if (booted) return;
  booted = true;
  void refetchMcp();
  const offChanged = api.on("mcp:changed", (ev) => {
    if (ev.type !== "mcp:changed") return;
    applyStatus(ev.status);
  });
  const offOpen = api.on("ws:open", () => {
    void refetchMcp();
  });
  bootOff = () => {
    offChanged();
    offOpen();
  };
}

export function useMcp(): McpStoreState {
  useEffect(() => {
    boot();
  }, []);
  return useMcpStore();
}

export function setMcpStatus(status: McpStatus): void {
  applyStatus(status);
}

/** Every "Sign in" button: asks for the page, opens it and keeps it for a link and a second try. */
export async function signInToTailscale(api: Pick<ApiInstance, "mcpSignIn">): Promise<void> {
  const { loginUrl } = await api.mcpSignIn();
  useMcpStore.setState({ loginUrl });
  openExternal(loginUrl);
}

export async function createConnectCode(
  api: Pick<ApiInstance, "createMcpConnectCode">,
  access: McpAccess,
): Promise<void> {
  const known = new Set(grantKeys(useMcpStore.getState().status));
  const code = await api.createMcpConnectCode(access);
  useMcpStore.setState({ connect: { ...code, access, known } });
}

export function clearConnectCode(): void {
  useMcpStore.setState({ connect: null });
}

export function setMcpPopupOpen(popupOpen: boolean): void {
  useMcpStore.setState({ popupOpen });
}

/** Test-only: reset the boot singleton and the store. */
export function __resetMcpBootForTests(): void {
  booted = false;
  bootOff?.();
  bootOff = null;
  useMcpStore.setState(EMPTY);
}
