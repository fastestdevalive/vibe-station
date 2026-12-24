/** Stateful Spaces mock: rules resolve to synthesised `viaRule` rows like the daemon's. */
import { ApiError } from "./errors";
import type { MockRevampContext } from "./mockRevampContext";
import type {
  AddSpaceMemberResponse,
  CreateSpaceBody,
  NewSpaceMember,
  PatchSpaceBody,
  PinSpaceBody,
  ReorderSpaceMembersBody,
  Space,
  SpaceMember,
} from "./types";
import { coveringMember, ruleCovers, spaceNeedsYou } from "@/lib/spaceMembership";

interface StoredSpace {
  id: string;
  name: string;
  icon?: string;
  pinnedAt?: string;
  importKey?: string;
  rev: number;
  createdAt: string;
  updatedAt: string;
  rows: SpaceMember[];
}

export function createSpacesMock(ctx: MockRevampContext, onSpaceGone: (id: string) => void) {
  const spaces = new Map<string, StoredSpace>();
  let seq = 0;

  /** Direct rows plus one synthesised row per session a rule brings in. */
  function resolve(sp: StoredSpace): Space {
    const current = ctx.sessions.filter((s) => !s.supersededBy && !s.archivedAt);
    const direct = new Set(sp.rows.filter((r) => r.kind === "session").map((r) => r.sessionId));
    const rules = sp.rows.filter((r) => r.kind !== "session");
    const viaRule: SpaceMember[] = current
      .filter((s) => s.type === "agent" && !direct.has(s.id) && rules.some((r) => ruleCovers(r, s)))
      .map((s, i) => ({
        id: `rule:${sp.id}:${s.id}`,
        kind: "session",
        sessionId: s.id,
        position: sp.rows.length + i + 1,
        addedAt: sp.createdAt,
        viaRule: true,
        covered: true,
      }));
    const members = [...sp.rows.map((r) => ({ ...r })), ...viaRule];
    const { rows: _rows, ...rest } = sp;
    return { ...rest, members, needsYou: spaceNeedsYou({ members }, current, {}) };
  }

  function need(id: string): StoredSpace {
    const sp = spaces.get(id);
    if (!sp) throw new ApiError(`Space '${id}' not found`, 404);
    return sp;
  }

  /** Bump `rev` and broadcast the membership and the row. */
  function changed(sp: StoredSpace): Space {
    sp.rev += 1;
    sp.updatedAt = ctx.nowIso();
    const space = resolve(sp);
    ctx.emit({ type: "space:members", spaceId: sp.id, rev: sp.rev, members: space.members });
    ctx.emit({ type: "space:upserted", space });
    return space;
  }

  function add(sp: StoredSpace, m: NewSpaceMember): AddSpaceMemberResponse {
    if (m.kind !== "session" && m.kind !== "worktree" && m.kind !== "folder") {
      throw new ApiError("space_member_kind_unsupported", 400, "space_member_kind_unsupported");
    }
    const sessions = ctx.sessions;
    const held = coveringMember({ members: sp.rows }, m, sessions);
    if (held) return { member: { ...held }, already: true, absorbed: [] };
    const member: SpaceMember = {
      id: `sm-${++seq}`,
      kind: m.kind,
      ...(m.sessionId ? { sessionId: m.sessionId } : {}),
      ...(m.baseKind ? { baseKind: m.baseKind } : {}),
      ...(m.baseId ? { baseId: m.baseId } : {}),
      ...(m.dir ? { dir: m.dir } : {}),
      position: sp.rows.length + 1,
      addedAt: ctx.nowIso(),
    };
    // A new rule absorbs the direct rows it now covers.
    const absorbed =
      member.kind === "session"
        ? []
        : sp.rows.filter((r) => {
            const s = sessions.find((x) => x.id === r.sessionId);
            return r.kind === "session" && !!s && ruleCovers(member, s);
          });
    sp.rows = [...sp.rows.filter((r) => !absorbed.includes(r)), member];
    return { member: { ...member }, absorbed: absorbed.map((r) => r.id) };
  }

  const api = {
    async listSpaces(): Promise<Space[]> {
      return [...spaces.values()].map(resolve);
    },
    async getSpace(id: string): Promise<Space> {
      return resolve(need(id));
    },
    async createSpace(body: CreateSpaceBody): Promise<Space> {
      const existing = body.importKey && [...spaces.values()].find((s) => s.importKey === body.importKey);
      if (existing) return resolve(existing);
      const now = ctx.nowIso();
      const sp: StoredSpace = {
        id: `sp-${Date.now()}-${++seq}`,
        name: body.name,
        ...(body.icon ? { icon: body.icon } : {}),
        ...(body.importKey ? { importKey: body.importKey } : {}),
        rev: 1,
        createdAt: now,
        updatedAt: now,
        rows: [],
      };
      for (const m of body.members ?? []) add(sp, m);
      spaces.set(sp.id, sp);
      const space = resolve(sp);
      ctx.emit({ type: "space:upserted", space });
      return space;
    },
    async patchSpace(id: string, body: PatchSpaceBody): Promise<Space> {
      const sp = need(id);
      if (body.name !== undefined) sp.name = body.name;
      if (body.icon !== undefined) sp.icon = body.icon ?? undefined;
      return changed(sp);
    },
    async deleteSpace(id: string): Promise<void> {
      if (!spaces.delete(id)) return;
      onSpaceGone(id);
      ctx.emit({ type: "space:deleted", spaceId: id });
    },
    async pinSpace(id: string, body: PinSpaceBody): Promise<{ ok: true; pinnedAt: string | null }> {
      const sp = need(id);
      sp.pinnedAt = body.pinned ? ctx.nowIso() : undefined;
      changed(sp);
      return { ok: true, pinnedAt: sp.pinnedAt ?? null };
    },
    async addSpaceMember(id: string, body: NewSpaceMember): Promise<AddSpaceMemberResponse> {
      const sp = need(id);
      const res = add(sp, body);
      if (!res.already) changed(sp);
      return res;
    },
    async removeSpaceMember(id: string, memberId: string): Promise<{ ok: true }> {
      const sp = need(id);
      if (memberId.startsWith("rule:")) throw new ApiError("member_via_rule", 409, "member_via_rule");
      sp.rows = sp.rows.filter((r) => r.id !== memberId);
      changed(sp);
      return { ok: true };
    },
    async reorderSpaceMembers(id: string, body: ReorderSpaceMembersBody): Promise<Space> {
      const sp = need(id);
      const rank = (r: SpaceMember) => {
        const i = body.ids.indexOf(r.id);
        return i < 0 ? body.ids.length + r.position : i;
      };
      sp.rows = [...sp.rows].sort((a, b) => rank(a) - rank(b)).map((r, i) => ({ ...r, position: i + 1 }));
      return changed(sp);
    },
    async openSpace(id: string): Promise<{ ok: true }> {
      need(id);
      ctx.emit({ type: "navigate", spaceId: id, newWindow: true });
      return { ok: true };
    },
  };

  return {
    api,
    /** A session was created (join `spaceId`) or removed: rule members may have changed. */
    sessionsChanged(joinSpaceId?: string, sessionId?: string): void {
      for (const sp of spaces.values()) {
        const joins = sp.id === joinSpaceId && !!sessionId;
        if (joins) add(sp, { kind: "session", sessionId });
        const gone = sp.rows.filter((r) => r.kind === "session" && !ctx.sessions.some((s) => s.id === r.sessionId));
        if (gone.length) sp.rows = sp.rows.filter((r) => !gone.includes(r));
        if (joins || gone.length || sp.rows.some((r) => r.kind !== "session")) changed(sp);
      }
    },
    /** Every space holding the session directly or by rule. */
    spaceIdsOf(sessionId: string): string[] {
      return [...spaces.values()]
        .filter((sp) => resolve(sp).members.some((m) => m.sessionId === sessionId))
        .map((sp) => sp.id);
    },
  };
}
