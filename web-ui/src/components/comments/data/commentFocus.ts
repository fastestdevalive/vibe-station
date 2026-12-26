import { create } from "zustand";

/** A thread another part of the app (composer row, chat card) asked its surface to show. */
export const useCommentFocus = create<{
  threadId: string | null;
  focus: (id: string | null) => void;
  /** A "Not finished" comment to continue in the preview of its file (which may not be mounted yet). */
  unfinishedId: string | null;
  resumeUnfinished: (id: string | null) => void;
  /** A thread whose card should open with its draft in the edit field. */
  editId: string | null;
  requestEdit: (id: string | null) => void;
}>((set) => ({
  threadId: null,
  focus: (threadId) => set({ threadId }),
  unfinishedId: null,
  resumeUnfinished: (unfinishedId) => set({ unfinishedId }),
  editId: null,
  requestEdit: (editId) => set({ editId }),
}));
