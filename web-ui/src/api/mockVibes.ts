/** Stateful Vibes mock: chats are real mock sessions; files live in memory. */
import { ApiError } from "./errors";
import type { MockRevampContext } from "./mockRevampContext";
import {
  VIBE_ICON_KEYS,
  type CreateVibeBody,
  type CreateVibeChatBody,
  type MemoryEntry,
  type PatchVibeBody,
  type PermissionChangeResult,
  type PermissionChoice,
  type Session,
  type Vibe,
  type VibeAboutResponse,
  type VibeDeletePreview,
  type VibeExternalActionBody,
  type VibeTopicResponse,
  type VibeTopicSummary,
} from "./types";

interface StoredVibe {
  row: Omit<Vibe, "chatCount" | "needsYou" | "memoryCount" | "folderFileCount" | "lastActivityAt">;
  about: string;
  memory: MemoryEntry[];
  topics: Map<string, string>;
}

const MEMORY_CAP = 200;

export function createVibesMock(
  ctx: MockRevampContext,
  hooks: {
    addSession: (sess: Session, spaceId?: string) => void;
    removeSession: (id: string) => void;
  },
) {
  const vibes = new Map<string, StoredVibe>();
  let seq = 0;

  const chats = (id: string) => ctx.sessions.filter((s) => s.vibeId === id && !s.supersededBy);
  const hash = (text: string) => `h${text.length}`;

  function view(v: StoredVibe): Vibe {
    const list = chats(v.row.id);
    const last = list.map((s) => s.lastActivityAt ?? s.createdAt).sort().at(-1);
    return {
      ...v.row,
      ...(last ? { lastActivityAt: last } : {}),
      chatCount: list.length,
      needsYou: list.filter((s) => s.state === "waiting_for_human").length,
      memoryCount: v.memory.length,
      folderFileCount: 2 + v.topics.size,
    };
  }

  function need(id: string): StoredVibe {
    const v = vibes.get(id);
    if (!v) throw new ApiError(`Vibe '${id}' not found`, 404);
    return v;
  }

  function upserted(v: StoredVibe): Vibe {
    const vibe = view(v);
    ctx.emit({ type: "vibe:upserted", vibe });
    return vibe;
  }

  function checkIcon(icon: string | undefined): void {
    if (icon !== undefined && !(VIBE_ICON_KEYS as readonly string[]).includes(icon)) {
      throw new ApiError("invalid_icon", 400, "invalid_icon");
    }
  }

  function create(body: CreateVibeBody): Vibe {
    checkIcon(body.icon);
    const slug = body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "vibe";
    const taken = new Set([...vibes.values()].map((v) => v.row.folder));
    let folder = `~/vibes/${slug}`;
    for (let n = 2; taken.has(folder); n++) folder = `~/vibes/${slug}-${n}`;
    const v: StoredVibe = {
      row: {
        id: `v-${Date.now()}-${++seq}`,
        name: body.name,
        icon: body.icon ?? VIBE_ICON_KEYS[0],
        folder,
        defaultCli: body.defaultCli,
        ...(body.defaultModeId ? { defaultModeId: body.defaultModeId } : {}),
        ...(body.defaultModel ? { defaultModel: body.defaultModel } : {}),
        createdAt: ctx.nowIso(),
      },
      about: "",
      memory: [],
      topics: new Map(),
    };
    vibes.set(v.row.id, v);
    return upserted(v);
  }

  function addMemory(id: string, text: string): MemoryEntry {
    const v = need(id);
    if (v.memory.length >= MEMORY_CAP) throw new ApiError("memory_full", 409, "memory_full");
    const entry = { entryId: `mem-${++seq}`, text };
    v.memory.push(entry);
    upserted(v);
    return { ...entry };
  }

  function createChat(body: CreateVibeChatBody): Session {
    const v = need(body.vibeId);
    const id = `sess-vibe-${Date.now()}-${++seq}`;
    const sess: Session = {
      id,
      worktreeId: null,
      projectId: null,
      vibeId: body.vibeId,
      dir: "",
      cli: body.cli ?? v.row.defaultCli,
      modeId: body.modeId ?? v.row.defaultModeId ?? null,
      modelOverride: body.model ?? v.row.defaultModel ?? null,
      type: "agent",
      name: `chat ${chats(body.vibeId).length + 1}`,
      isMain: false,
      state: body.prompt ? "working" : "idle",
      lifecycleState: body.prompt ? "working" : "idle",
      channel: body.channel ?? "json",
      tmuxName: id,
      createdAt: ctx.nowIso(),
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: Date.now(),
    };
    hooks.addSession(sess, body.spaceId);
    upserted(v);
    return structuredClone(sess);
  }

  const api = {
    async listVibes(): Promise<Vibe[]> {
      return [...vibes.values()].map(view);
    },
    async getVibe(id: string): Promise<Vibe> {
      return view(need(id));
    },
    async createVibe(body: CreateVibeBody): Promise<Vibe> {
      return create(body);
    },
    async createVibeChat(body: CreateVibeChatBody): Promise<Session> {
      return createChat(body);
    },
    async patchVibe(id: string, body: PatchVibeBody): Promise<Vibe> {
      const v = need(id);
      checkIcon(body.icon);
      if (body.name !== undefined) v.row.name = body.name;
      if (body.icon !== undefined) v.row.icon = body.icon;
      if (body.defaultCli !== undefined) v.row.defaultCli = body.defaultCli;
      if (body.defaultModeId !== undefined) v.row.defaultModeId = body.defaultModeId ?? undefined;
      if (body.defaultModel !== undefined) v.row.defaultModel = body.defaultModel ?? undefined;
      return upserted(v);
    },
    async deleteVibe(id: string): Promise<{ ok: true }> {
      need(id);
      for (const chat of chats(id)) hooks.removeSession(chat.id);
      vibes.delete(id);
      ctx.emit({ type: "vibe:deleted", vibeId: id });
      return { ok: true };
    },
    async getVibeDeletePreview(id: string): Promise<VibeDeletePreview> {
      const v = need(id);
      const list = chats(id);
      return {
        chatCount: list.length,
        runningCount: list.filter((s) => s.state === "working").length,
        memory: { entries: v.memory.length, topics: v.topics.size },
        folder: { path: v.row.folder, fileCount: view(v).folderFileCount, isSymlink: false },
      };
    },
    async pinVibe(id: string, pinned: boolean): Promise<{ ok: true; pinnedAt: string | null }> {
      const v = need(id);
      v.row.pinnedAt = pinned ? ctx.nowIso() : undefined;
      upserted(v);
      return { ok: true, pinnedAt: v.row.pinnedAt ?? null };
    },
    async patchVibePermissions(id: string, choice: PermissionChoice): Promise<PermissionChangeResult> {
      const v = need(id);
      v.row.permissionChoice = choice;
      upserted(v);
      return { permissionChoice: choice, cannotAsk: 0, waiting: 0 };
    },
    async getVibeAbout(id: string): Promise<VibeAboutResponse> {
      const { about } = need(id);
      return { text: about, hash: hash(about) };
    },
    async putVibeAbout(id: string, text: string): Promise<VibeAboutResponse> {
      need(id).about = text;
      return { text, hash: hash(text) };
    },
    async listVibeMemory(id: string): Promise<MemoryEntry[]> {
      return need(id).memory.map((e) => ({ ...e }));
    },
    async addVibeMemory(id: string, text: string): Promise<MemoryEntry> {
      return addMemory(id, text);
    },
    async replaceVibeMemory(id: string, entryId: string, text: string): Promise<MemoryEntry> {
      const entry = need(id).memory.find((e) => e.entryId === entryId);
      if (!entry) throw new ApiError("not found", 404);
      entry.text = text;
      return { ...entry };
    },
    async deleteVibeMemory(id: string, entryId: string): Promise<{ ok: true }> {
      const v = need(id);
      v.memory = v.memory.filter((e) => e.entryId !== entryId);
      upserted(v);
      return { ok: true };
    },
    async listVibeTopics(id: string): Promise<VibeTopicSummary[]> {
      return [...need(id).topics].map(([name, text]) => ({ name, firstLine: text.split("\n")[0] ?? "" }));
    },
    async getVibeTopic(id: string, name: string): Promise<VibeTopicResponse> {
      const text = need(id).topics.get(name);
      if (text === undefined) throw new ApiError("not found", 404);
      return { name, text, hash: hash(text) };
    },
    async putVibeTopic(id: string, name: string, text: string): Promise<VibeTopicResponse> {
      const v = need(id);
      v.topics.set(name, text);
      upserted(v);
      return { name, text, hash: hash(text) };
    },
    async deleteVibeTopic(id: string, name: string): Promise<{ ok: true }> {
      const v = need(id);
      v.topics.delete(name);
      upserted(v);
      return { ok: true };
    },
    async keepVibeExternal(id: string, _body: VibeExternalActionBody): Promise<{ ok: true }> {
      upserted(need(id));
      return { ok: true };
    },
    async revertVibeExternal(id: string, _body: VibeExternalActionBody): Promise<{ ok: true }> {
      upserted(need(id));
      return { ok: true };
    },
  };

  return { api, create, createChat, addMemory };
}
