import { create } from "zustand";
import type { CommentTarget } from "@/api/types";

/** Text typed into a new comment box and not added yet. Kept in this browser only. */
export interface Unfinished {
  id: string;
  scopeId: string;
  /** The thread key: file path, page address or device id. */
  key: string;
  target: CommentTarget;
  text: string;
}

const KEY = "vst-comment-unfinished";

function load(): Unfinished[] {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    // Entries written before `key` carry the file as `path`.
    return (raw as (Unfinished & { path?: string })[]).map(({ path, ...u }) => ({ ...u, key: u.key ?? path ?? "" }));
  } catch {
    return [];
  }
}

function store(items: Unfinished[]): Unfinished[] {
  try {
    if (items.length) globalThis.localStorage?.setItem(KEY, JSON.stringify(items));
    else globalThis.localStorage?.removeItem(KEY);
  } catch {
    /* storage unavailable: the text just doesn't survive a reload */
  }
  return items;
}

/** Boxes that were open when their preview unmounted (a tab not on screen): they reopen when it is shown again. */
export const leftOpen = new Set<string>();

interface UnfinishedState {
  items: Unfinished[];
  /** Add or update; empty text removes. */
  keep: (item: Unfinished) => void;
  remove: (id: string) => void;
}

export const useUnfinishedStore = create<UnfinishedState>((set) => ({
  items: load(),
  keep: (item) =>
    set((s) => {
      const rest = s.items.filter((x) => x.id !== item.id);
      return { items: store(item.text.trim() ? [...rest, item] : rest) };
    }),
  remove: (id) => set((s) => ({ items: store(s.items.filter((x) => x.id !== id)) })),
}));
