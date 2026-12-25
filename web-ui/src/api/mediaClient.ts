import { ApiError } from "./errors";
import type { MediaTicketRequest, FileScope, MediaTicketResponse } from "./types";

interface Deps {
  baseUrl: () => string;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Media tickets: a short-lived URL that lets a `<video>` (which can't send a Bearer header) GET one file.
 * The URL is a secret: never put it in an `href`, a `title`, an error text or a log.
 */
export function createMediaClient({ baseUrl, apiFetch }: Deps) {
  return {
    /** `path` is root-relative, or the whole absolute path with `absolute: true`. The returned url is absolute. */
    async createMediaTicket(scopeId: string, path: string, scope: FileScope = "worktree", opts?: { absolute?: boolean }): Promise<MediaTicketResponse> {
      const base = baseUrl();
      const seg = scope === "project" ? "projects" : "worktrees";
      const body: MediaTicketRequest = { path, ...(opts?.absolute ? { absolute: true } : {}) };
      const res = await apiFetch(`${base}/${seg}/${encodeURIComponent(scopeId)}/media-tickets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new ApiError("Failed to open video", res.status);
      const ticket = (await res.json()) as MediaTicketResponse;
      // The daemon answers with a path ("/api/media/…"); resolve it against the daemon's origin.
      return { ...ticket, url: new URL(ticket.url, new URL(base, window.location.origin)).toString() };
    },
  };
}
