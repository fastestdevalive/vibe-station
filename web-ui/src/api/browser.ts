import { isTauri } from "@/lib/links/openExternal";
import { ApiError, parseErrorBody } from "./errors";
import type {
  AddTargetAssetsRequest,
  AddTargetAssetsResponse,
  AllowProjectResponse,
  BrowserCommandRequest,
  BrowserCommandResponse,
  BrowserCommandResultAck,
  BrowserCommandResultRequest,
  BrowserLocalAddressesResponse,
  BrowserTargetInfo,
  BrowserTargetsResponse,
  CreateBrowserTargetRequest,
  SaveScreenshotRequest,
  SaveScreenshotResponse,
  TakeBrowserOpensRequest,
  TakeBrowserOpensResponse,
} from "./types";

interface Deps {
  baseUrl: () => string;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

const enc = encodeURIComponent;
const JSON_HEADERS = { "Content-Type": "application/json" };

/**
 * Host the `vst-browser` listeners should advertise to this client.
 * Tauri's webview origin (`tauri://localhost` on macOS, `http://tauri.localhost`
 * on Linux/Windows) is not a listener address, so Tauri windows talk to loopback
 * (matching the desktop CSP). Vite dev / LAN / Tailscale browsers keep the page
 * hostname so listeners bind and advertise reachable addresses.
 */
export function resolveBrowserClientHost(): string {
  if (typeof window === "undefined") return "127.0.0.1";
  const { protocol, hostname } = window.location;
  if (isTauri() || protocol === "tauri:" || hostname === "tauri.localhost") {
    return "127.0.0.1";
  }
  return hostname || "127.0.0.1";
}

async function failure(res: Response): Promise<never> {
  const { code, message } = parseErrorBody(await res.text(), res.statusText);
  throw new ApiError(message || res.statusText, res.status, code);
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) return failure(res);
  return res.json() as Promise<T>;
}

/**
 * In-app browser target REST methods (mirrors `rust/vst-daemon/src/browser_routes.rs`).
 * Kept out of `client.ts` (over the size guideline); spread into the client object,
 * mirrored by `createMockBrowser` in `mock.ts`.
 */
export function createBrowserClient({ baseUrl, apiFetch }: Deps) {
  const post = (url: string, body: unknown) =>
    apiFetch(url, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });

  return {
    async createBrowserTarget(body: CreateBrowserTargetRequest): Promise<BrowserTargetInfo> {
      const res = await post(`${baseUrl()}/browser/targets`, body);
      return json<BrowserTargetInfo>(res);
    },

    async browserLocalAddresses(): Promise<BrowserLocalAddressesResponse> {
      const res = await apiFetch(`${baseUrl()}/browser/local-addresses`);
      return json<BrowserLocalAddressesResponse>(res);
    },
    async listBrowserTargets(): Promise<BrowserTargetsResponse> {
      const res = await apiFetch(`${baseUrl()}/browser/targets`);
      return json<BrowserTargetsResponse>(res);
    },

    async getBrowserTarget(id: string): Promise<BrowserTargetInfo> {
      const res = await apiFetch(`${baseUrl()}/browser/targets/${enc(id)}`);
      return json<BrowserTargetInfo>(res);
    },

    async deleteBrowserTarget(id: string): Promise<void> {
      const res = await apiFetch(`${baseUrl()}/browser/targets/${enc(id)}`, { method: "DELETE" });
      if (!res.ok) return failure(res);
    },

    async allowBrowserProject(id: string): Promise<AllowProjectResponse> {
      const res = await post(`${baseUrl()}/browser/targets/${enc(id)}/allow-project`, {});
      return json<AllowProjectResponse>(res);
    },

    async addBrowserTargetAssets(id: string, body: AddTargetAssetsRequest): Promise<AddTargetAssetsResponse> {
      const res = await post(`${baseUrl()}/browser/targets/${enc(id)}/add-assets`, body);
      return json<AddTargetAssetsResponse>(res);
    },

    async saveBrowserScreenshot(body: SaveScreenshotRequest): Promise<SaveScreenshotResponse> {
      const res = await post(`${baseUrl()}/browser/screenshots`, body);
      return json<SaveScreenshotResponse>(res);
    },

    /** Returns and removes the scope's pending agent opens. */
    async takeBrowserOpens(body: TakeBrowserOpensRequest): Promise<TakeBrowserOpensResponse> {
      const res = await post(`${baseUrl()}/browser/opens/take`, body);
      return json<TakeBrowserOpensResponse>(res);
    },

    async browserCommand(body: BrowserCommandRequest): Promise<BrowserCommandResponse> {
      const res = await post(`${baseUrl()}/browser/command`, body);
      return json<BrowserCommandResponse>(res);
    },

    async reportBrowserCommandResult(body: BrowserCommandResultRequest): Promise<BrowserCommandResultAck> {
      const res = await post(`${baseUrl()}/browser/command-result`, body);
      return json<BrowserCommandResultAck>(res);
    },
  };
}

export type BrowserClient = ReturnType<typeof createBrowserClient>;
