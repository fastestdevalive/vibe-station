import { create } from "zustand";
import type { Folder, FolderBaseKind } from "@/api/types";

/** Key of one base's folder list. */
export function folderListKey(baseKind: FolderBaseKind, baseId: string): string {
  return `${baseKind}:${baseId}`;
}

/** The daemon's `Folder[]` per project/worktree, filled by server sync. */
export interface FoldersState {
  byBase: Record<string, Folder[]>;
  setFolders: (baseKind: FolderBaseKind, baseId: string, folders: Folder[]) => void;
  /** `folder:changed`: replace one row; a folder with no pin and no sessions is no longer listed. */
  upsertFolder: (folder: Folder) => void;
}

export const useFoldersStore = create<FoldersState>()((set) => ({
  byBase: {},
  setFolders: (baseKind, baseId, folders) =>
    set((s) => ({ byBase: { ...s.byBase, [folderListKey(baseKind, baseId)]: folders } })),
  upsertFolder: (folder) =>
    set((s) => {
      const key = folderListKey(folder.baseKind, folder.baseId);
      const list = s.byBase[key] ?? [];
      const listed = !!folder.pinnedAt || folder.sessionCount > 0;
      const next = !listed
        ? list.filter((f) => f.dir !== folder.dir)
        : list.some((f) => f.dir === folder.dir)
          ? list.map((f) => (f.dir === folder.dir ? folder : f))
          : [...list, folder];
      return { byBase: { ...s.byBase, [key]: next } };
    }),
}));
