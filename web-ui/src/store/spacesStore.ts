import { create } from "zustand";
import type { Space, SpaceMember } from "@/api/types";

/** Spaces cache, filled by server sync. A write older than the held `rev` is ignored. */
export interface SpacesState {
  spaces: Space[];
  loaded: boolean;
  setSpaces: (spaces: Space[]) => void;
  upsertSpace: (space: Space) => void;
  removeSpace: (id: string) => void;
  setMembers: (spaceId: string, rev: number, members: SpaceMember[]) => void;
}

export const useSpacesStore = create<SpacesState>()((set) => ({
  spaces: [],
  loaded: false,
  setSpaces: (spaces) =>
    set((s) => ({
      spaces: spaces.map((next) => {
        const held = s.spaces.find((x) => x.id === next.id);
        return held && held.rev > next.rev ? held : next;
      }),
      loaded: true,
    })),
  upsertSpace: (space) =>
    set((s) => {
      const held = s.spaces.find((x) => x.id === space.id);
      if (held && held.rev > space.rev) return s;
      return { spaces: held ? s.spaces.map((x) => (x.id === space.id ? space : x)) : [...s.spaces, space] };
    }),
  removeSpace: (id) => set((s) => ({ spaces: s.spaces.filter((x) => x.id !== id) })),
  setMembers: (spaceId, rev, members) =>
    set((s) => ({
      spaces: s.spaces.map((x) => (x.id === spaceId && rev >= x.rev ? { ...x, rev, members } : x)),
    })),
}));
