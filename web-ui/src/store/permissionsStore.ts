import { create } from "zustand";
import type { PermissionLevel, SessionPermissions } from "@/api/types";

interface PermissionsState {
  bySession: Record<string, SessionPermissions>;
  globalDefault: PermissionLevel;
  applySnapshot: (snap: SessionPermissions) => boolean;
  removeSession: (sessionId: string) => void;
  setGlobalDefault: (level: PermissionLevel) => void;
  reset: () => void;
}

export const usePermissionsStore = create<PermissionsState>((set) => ({
  bySession: {},
  globalDefault: "auto_approve",
  applySnapshot: (snap) => {
    let applied = false;
    set((state) => {
      const existing = state.bySession[snap.sessionId];
      if (existing && snap.rev < existing.rev) {
        return state;
      }
      applied = true;
      return {
        bySession: {
          ...state.bySession,
          [snap.sessionId]: snap,
        },
      };
    });
    return applied;
  },
  removeSession: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.bySession)) return state;
      const next = { ...state.bySession };
      delete next[sessionId];
      return { bySession: next };
    }),
  setGlobalDefault: (level) => set({ globalDefault: level }),
  reset: () => set({ bySession: {}, globalDefault: "auto_approve" }),
}));
