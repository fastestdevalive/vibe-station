/** Stateful folders (derived from session `dir`s) and base-layout (rev conflicts) mock. */
import { permuteSortOrders } from "@/lib/sidebarTree";
import { ApiError } from "./errors";
import type { MockRevampContext } from "./mockRevampContext";
import type {
  BaseKind,
  BaseOrderBody,
  BaseOrderResult,
  Folder,
  FolderBaseKind,
  LayoutResponse,
  PatchFolderFlagBody,
  PutLayoutBody,
  Session,
} from "./types";

export function createFoldersMock(ctx: MockRevampContext) {
  const flags = new Map<string, { hiddenAt: string | null; pinnedAt: string | null; sortOrder: number | null }>();
  const layouts = new Map<string, LayoutResponse>();
  const key = (kind: string, id: string, dir: string) => `${kind}\0${id}\0${dir}`;

  const inBase = (s: Session, kind: FolderBaseKind, id: string) =>
    kind === "worktree" ? s.worktreeId === id : !s.worktreeId && s.projectId === id;

  function folder(baseKind: FolderBaseKind, baseId: string, dir: string): Folder {
    const f = flags.get(key(baseKind, baseId, dir));
    return {
      baseKind,
      baseId,
      dir,
      hiddenAt: f?.hiddenAt ?? null,
      pinnedAt: f?.pinnedAt ?? null,
      sortOrder: f?.sortOrder ?? null,
      sessionCount: ctx.sessions.filter((s) => !s.supersededBy && s.dir === dir && inBase(s, baseKind, baseId)).length,
      submodule: false,
      missing: false,
    };
  }

  /** Daemon rule: every dir with a live session row, plus pinned rows. */
  function list(baseKind: FolderBaseKind, baseId: string): Folder[] {
    const dirs = new Set(
      ctx.sessions.filter((s) => s.dir && !s.supersededBy && inBase(s, baseKind, baseId)).map((s) => s.dir!),
    );
    const prefix = key(baseKind, baseId, "");
    for (const [k, f] of flags) if (f.pinnedAt && k.startsWith(prefix)) dirs.add(k.slice(prefix.length));
    return [...dirs].sort().map((dir) => folder(baseKind, baseId, dir));
  }

  function patch(body: PatchFolderFlagBody, change: { hiddenAt?: string | null; pinnedAt?: string | null }): Folder {
    const k = key(body.baseKind, body.baseId, body.dir);
    flags.set(k, { hiddenAt: null, pinnedAt: null, sortOrder: null, ...flags.get(k), ...change });
    const next = folder(body.baseKind, body.baseId, body.dir);
    ctx.emit({ type: "folder:changed", folder: next });
    return next;
  }

  /** Daemon rule: the listed rows (`d:`/`w:`/`s:` keys) permute their current sort orders. */
  function order(kind: FolderBaseKind, id: string, body: BaseOrderBody): BaseOrderResult {
    const rows = body.keys.map((k) => ({ type: k.slice(0, 2), ref: k.slice(2) }));
    const values = permuteSortOrders(
      rows.map(({ type, ref }) => {
        if (type === "d:") return flags.get(key(kind, id, ref))?.sortOrder ?? null;
        const list: { id: string; sortOrder?: number | null }[] = type === "w:" ? ctx.worktrees : ctx.sessions;
        return list.find((x) => x.id === ref)?.sortOrder ?? 0;
      }),
    );
    rows.forEach(({ type, ref }, i) => {
      const sortOrder = values[i]!;
      if (type === "d:") {
        const fk = key(kind, id, ref);
        flags.set(fk, { hiddenAt: null, pinnedAt: null, ...flags.get(fk), sortOrder });
        ctx.emit({ type: "folder:changed", folder: folder(kind, id, ref) });
      } else if (type === "w:") {
        const w = ctx.worktrees.find((x) => x.id === ref);
        if (!w) return;
        w.sortOrder = sortOrder;
        ctx.emit({ type: "worktree:updated", worktree: structuredClone(w) });
      } else if (type === "s:") {
        const s = ctx.sessions.find((x) => x.id === ref);
        if (!s) return;
        s.sortOrder = sortOrder;
        ctx.emit({ type: "session:updated", sessionId: s.id, sortOrder });
      }
    });
    return { ok: true };
  }

  const api = {
    async listProjectFolders(projectId: string): Promise<Folder[]> {
      return list("project", projectId);
    },
    async listWorktreeFolders(worktreeId: string): Promise<Folder[]> {
      return list("worktree", worktreeId);
    },
    async pinFolder(body: PatchFolderFlagBody): Promise<Folder> {
      return patch(body, { pinnedAt: body.value ? ctx.nowIso() : null });
    },
    async hideFolder(body: PatchFolderFlagBody): Promise<Folder> {
      // Hiding also unpins.
      return patch(body, body.value ? { hiddenAt: ctx.nowIso(), pinnedAt: null } : { hiddenAt: null });
    },
    async putProjectBaseOrder(projectId: string, body: BaseOrderBody): Promise<BaseOrderResult> {
      return order("project", projectId, body);
    },
    async putWorktreeBaseOrder(worktreeId: string, body: BaseOrderBody): Promise<BaseOrderResult> {
      return order("worktree", worktreeId, body);
    },
    async getBaseLayout(baseKind: BaseKind, baseId: string, dir = ""): Promise<LayoutResponse> {
      return structuredClone(layouts.get(key(baseKind, baseId, dir)) ?? { rev: 0, json: null });
    },
    async putBaseLayout(baseKind: BaseKind, baseId: string, dir: string, body: PutLayoutBody): Promise<LayoutResponse> {
      const k = key(baseKind, baseId, dir);
      if (body.rev !== (layouts.get(k)?.rev ?? 0)) throw new ApiError("rev_conflict", 409, "rev_conflict");
      const next = { rev: body.rev + 1, json: structuredClone(body.json) };
      layouts.set(k, next);
      ctx.emit({ type: "base:layout", baseKind, baseId, dir, rev: next.rev, clientId: body.clientId });
      return structuredClone(next);
    },
  };

  return {
    api,
    /** `folder:changed` for a session's folder after it was created. */
    sessionsChanged(s: Session): void {
      if (!s.dir) return;
      const kind: FolderBaseKind = s.worktreeId ? "worktree" : "project";
      const id = s.worktreeId ?? s.projectId;
      if (id) ctx.emit({ type: "folder:changed", folder: folder(kind, id, s.dir) });
    },
    dropSpaceLayout(id: string): void {
      layouts.delete(key("space", id, ""));
    },
    setSpaceLayout(id: string, json: unknown): void {
      layouts.set(key("space", id, ""), { rev: 1, json: structuredClone(json) });
    },
  };
}
