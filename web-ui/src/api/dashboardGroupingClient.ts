import { ApiError, parseErrorBody } from "./errors";
import type { DashboardGrouping, DashboardGroupingDoc } from "./types";

interface Deps {
  baseUrl: () => string;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

/** Server-owned dashboard grouping REST methods (`GET/PUT /dashboard-grouping`);
 *  spread into the client object and mirrored by `mockDashboardGrouping.ts`. */
export function createDashboardGroupingClient({ baseUrl, apiFetch }: Deps) {
  return {
    /** The shared grouping doc, or `null` when the daemon does not support it
     *  (404/405, any other non-ok, or a non-JSON body such as the SPA's HTML
     *  fallback). THROWS on 5xx or a network failure so the caller can tell
     *  "unsupported" from "unreachable". */
    async getDashboardGrouping(): Promise<DashboardGroupingDoc | null> {
      const res = await apiFetch(`${baseUrl()}/dashboard-grouping`);
      if (res.status >= 500) throw new ApiError(res.statusText || "Server error", res.status);
      if (!res.ok) return null;
      if (!(res.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return null;
      try {
        return (await res.json()) as DashboardGroupingDoc;
      } catch {
        return null;
      }
    },

    /** Last-writer-wins PUT; failures throw an `ApiError` carrying the daemon code. */
    async putDashboardGrouping(grouping: DashboardGrouping, clientId: string): Promise<DashboardGroupingDoc> {
      const res = await apiFetch(`${baseUrl()}/dashboard-grouping`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grouping, clientId }),
      });
      if (!res.ok) {
        const { code, message } = parseErrorBody(await res.text(), res.statusText);
        throw new ApiError(message, res.status, code);
      }
      return (await res.json()) as DashboardGroupingDoc;
    },
  };
}
