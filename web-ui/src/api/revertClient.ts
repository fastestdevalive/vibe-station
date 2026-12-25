import { ApiError, PlanChangedError, parseErrorBody } from "./errors";
import type {
  ForkBody,
  ForkResult,
  RevertBody,
  RevertDiff,
  RevertPreview,
  RevertResult,
  UndoBody,
  UndoPreview,
  UndoResult,
} from "./types";

interface Deps {
  baseUrl: () => string;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

async function parse<T>(res: Response): Promise<T> {
  if (res.ok) return (await res.json()) as T;
  const { code, message, fields } = parseErrorBody(await res.text(), res.statusText);
  // The daemon puts the sentence in `error` and the machine code in `code`.
  const reason = typeof fields.code === "string" ? fields.code : code;
  const text = typeof fields.error === "string" ? fields.error : message;
  if (reason === "plan_changed") throw new PlanChangedError(text, res.status, fields.preview);
  throw new ApiError(text, res.status, reason);
}

/** Fork, Revert and Undo REST methods, spread into the client object; mirrored by `mockRevert.ts`. */
export function createRevertClient({ baseUrl, apiFetch }: Deps) {
  const url = (sessionId: string, path: string) => `${baseUrl()}/sessions/${encodeURIComponent(sessionId)}/${path}`;
  const post = async <T>(sessionId: string, path: string, body: unknown): Promise<T> =>
    parse<T>(
      await apiFetch(url(sessionId, path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const get = async <T>(sessionId: string, path: string, query?: Record<string, string>): Promise<T> =>
    parse<T>(await apiFetch(url(sessionId, query ? `${path}?${new URLSearchParams(query)}` : path)));

  return {
    forkSession: (sessionId: string, body: ForkBody) => post<ForkResult>(sessionId, "fork", body),
    revertPreview: (sessionId: string, turnId: string) => get<RevertPreview>(sessionId, "revert/preview", { turnId }),
    revertDiff: (sessionId: string, turnId: string, path: string) =>
      get<RevertDiff>(sessionId, "revert/diff", { turnId, path }),
    revertSession: (sessionId: string, body: RevertBody) => post<RevertResult>(sessionId, "revert", body),
    undoPreview: (sessionId: string) => get<UndoPreview>(sessionId, "revert/undo/preview"),
    undoDiff: (sessionId: string, path: string) => get<RevertDiff>(sessionId, "revert/undo/diff", { path }),
    undoRevert: (sessionId: string, body: UndoBody) => post<UndoResult>(sessionId, "revert/undo", body),
  };
}
