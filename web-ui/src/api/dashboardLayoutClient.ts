import { ApiError, parseErrorBody } from "./errors";
import type { DashboardLayoutDoc, PutDashboardLayoutBody } from "./types";

interface Deps {
  baseUrl: () => string;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

export type DashboardLayoutPatch = Omit<PutDashboardLayoutBody, "clientId">;

/** Server-owned dashboard layout REST methods (`GET/PUT /dashboard-layout`);
 *  spread into the client object and mirrored by `mockDashboardLayout.ts`. */
export function createDashboardLayoutClient({ baseUrl, apiFetch }: Deps) {
  return {
    /** The shared layout doc, or `null` when the daemon does not support it
     *  (404/405, any other non-ok, or a non-JSON body such as the SPA's HTML
     *  fallback). THROWS on 5xx or a network failure so the caller can tell
     *  "unsupported" from "unreachable". */
    async getDashboardLayout(): Promise<DashboardLayoutDoc | null> {
      const res = await apiFetch(`${baseUrl()}/dashboard-layout`);
      if (res.status >= 500) throw new ApiError(res.statusText || "Server error", res.status);
      if (!res.ok) return null;
      if (!(res.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return null;
      try {
        return (await res.json()) as DashboardLayoutDoc;
      } catch {
        return null;
      }
    },

    /** Patch-merge PUT; failures throw an `ApiError` carrying the daemon code. */
    async putDashboardLayout(patch: DashboardLayoutPatch, clientId: string): Promise<DashboardLayoutDoc> {
      const res = await apiFetch(`${baseUrl()}/dashboard-layout`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...patch, clientId }),
      });
      if (!res.ok) {
        const { code, message } = parseErrorBody(await res.text(), res.statusText);
        throw new ApiError(message, res.status, code);
      }
      return (await res.json()) as DashboardLayoutDoc;
    },
  };
}
