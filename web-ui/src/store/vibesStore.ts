import { create } from "zustand";
import type { Session, SessionState, Vibe } from "@/api/types";
import { sessionNeedsYou } from "@/lib/worktreeStatus";

/** A file of a Vibe edited outside vibe-station, awaiting Keep or Revert. Never log `previous`. */
export interface VibeExternalChange {
  changedLines: number;
  previous?: string;
}

/** Vibes cache, filled by server sync. */
export interface VibesState {
  vibes: Vibe[];
  loaded: boolean;
  /** vibeId → file → pending outside edit (from `vibe:external`; lost on reload, `externalPending` stays). */
  external: Record<string, Record<string, VibeExternalChange>>;
  setVibes: (vibes: Vibe[]) => void;
  upsertVibe: (vibe: Vibe) => void;
  removeVibe: (id: string) => void;
  setExternal: (vibeId: string, file: string, change: VibeExternalChange) => void;
  /** After Keep or Revert. */
  clearExternal: (vibeId: string, file: string) => void;
}

export const useVibesStore = create<VibesState>()((set) => ({
  vibes: [],
  loaded: false,
  external: {},
  setVibes: (vibes) => set({ vibes, loaded: true }),
  upsertVibe: (vibe) =>
    set((s) => ({
      vibes: s.vibes.some((x) => x.id === vibe.id)
        ? s.vibes.map((x) => (x.id === vibe.id ? vibe : x))
        : [...s.vibes, vibe],
    })),
  removeVibe: (id) =>
    set((s) => {
      const { [id]: _gone, ...external } = s.external;
      return { vibes: s.vibes.filter((x) => x.id !== id), external };
    }),
  setExternal: (vibeId, file, change) =>
    set((s) => ({ external: { ...s.external, [vibeId]: { ...s.external[vibeId], [file]: change } } })),
  clearExternal: (vibeId, file) =>
    set((s) => {
      const { [file]: _gone, ...rest } = s.external[vibeId] ?? {};
      return { external: { ...s.external, [vibeId]: rest } };
    }),
}));

/** Chat count, needs-you count and last activity derived from sessions (the row's fields go stale). */
export function vibeRollup(
  vibeId: string,
  sessions: Session[],
  sessionStates: Record<string, SessionState>,
): { chats: Session[]; needsYou: number; lastActivityAt: string | null } {
  const chats = sessions.filter((s) => s.vibeId === vibeId && !s.supersededBy && !s.archivedAt);
  const times = chats.map((s) => s.lastActivityAt ?? s.createdAt).sort();
  return {
    chats,
    needsYou: chats.filter((s) => sessionNeedsYou(s, sessionStates)).length,
    lastActivityAt: times.at(-1) ?? null,
  };
}
