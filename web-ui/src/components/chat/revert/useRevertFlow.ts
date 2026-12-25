import { useCallback, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import { PlanChangedError } from "@/api/errors";
import type { RevertPreview, UndoPreview } from "@/api/types";
import { apiErrorText } from "@/lib/apiErrorText";
import { fromWire } from "@/lib/mentions";
import { showToast } from "@/lib/toast";
import { readComposer, replaceComposer } from "../composerHandoff";
import {
  APPROXIMATE_MEMORY_TEXT,
  carryTicks,
  choices,
  defaultTicks,
  hasContent,
  holdsMessage,
  overwrites,
  type RevertMode,
} from "./revertModel";

export interface RevertDialogState {
  sessionId: string;
  /** Tells two openings apart, so a late answer is dropped. */
  id: number;
  mode: RevertMode;
  /** The message reverted to; empty for Undo. */
  turnId: string;
  /** Absent while the files are being checked. */
  preview?: RevertPreview | UndoPreview;
  /** "Revert file changes" / "Restore file changes". */
  filesOn: boolean;
  ticks: Set<string>;
  /** Counts refreshed lists; above 0 the dialog says the files changed. */
  refreshed: number;
  submitting: boolean;
}

/** The Revert and Undo dialog of one chat: what it shows and what its buttons do. */
export function useRevertFlow(api: ApiInstance, sessionId: string | null) {
  const [dialog, setDialog] = useState<RevertDialogState | null>(null);
  const opened = useRef(0);

  /** Change the dialog only if it is still the opening `id`. */
  const update = useCallback((id: number, change: (d: RevertDialogState) => RevertDialogState | null) => {
    setDialog((d) => (d?.id === id ? change(d) : d));
  }, []);

  const open = useCallback(
    async (mode: RevertMode, turnId: string) => {
      if (!sessionId) return;
      const id = ++opened.current;
      setDialog({ sessionId, id, mode, turnId, filesOn: true, ticks: new Set(), refreshed: 0, submitting: false });
      try {
        const preview = mode === "revert" ? await api.revertPreview(sessionId, turnId) : await api.undoPreview(sessionId);
        update(id, (d) => ({ ...d, preview, ticks: defaultTicks(preview.files) }));
      } catch (err) {
        showToast(apiErrorText(err, "Couldn't check the files."));
        update(id, () => null);
      }
    },
    [api, sessionId, update],
  );

  const openRevert = useCallback((turnId: string) => void open("revert", turnId), [open]);
  const openUndo = useCallback(() => void open("undo", ""), [open]);
  const close = useCallback(() => setDialog((d) => (d?.submitting ? d : null)), []);

  const setFilesOn = (filesOn: boolean) => setDialog((d) => d && { ...d, filesOn });
  const toggle = (path: string) =>
    setDialog((d) => {
      if (!d) return d;
      const ticks = new Set(d.ticks);
      if (!ticks.delete(path)) ticks.add(path);
      return { ...d, ticks };
    });
  /** The list header: every row except those that would overwrite edits. */
  const toggleAll = (on: boolean) =>
    setDialog((d) => {
      if (!d?.preview) return d;
      const ticks = new Set(d.ticks);
      for (const file of d.preview.files) {
        if (overwrites(file)) continue;
        if (on) ticks.add(file.path);
        else ticks.delete(file.path);
      }
      return { ...d, ticks };
    });

  const loadDiff = (path: string) => {
    if (!dialog) return Promise.reject(new Error("no dialog"));
    return dialog.mode === "revert"
      ? api.revertDiff(dialog.sessionId, dialog.turnId, path)
      : api.undoDiff(dialog.sessionId, path);
  };

  /** Revert: the message replaces the composer. */
  async function revert(d: RevertDialogState, preview: RevertPreview) {
    const composer = readComposer(api, d.sessionId);
    const result = await api.revertSession(d.sessionId, {
      turnId: d.turnId,
      files: d.filesOn ? choices(preview.files, d.ticks) : [],
      ...(hasContent(composer) ? { replacedDraft: composer } : {}),
    });
    replaceComposer(api, d.sessionId, {
      text: fromWire(result.message.text, result.message.mentions),
      attachments: result.message.attachments,
    });
    if (preview.memory === "exact" && result.memory === "approximate") showToast(APPROXIMATE_MEMORY_TEXT);
  }

  /** Undo: the replaced draft comes back only over an unchanged returned message. */
  async function undo(d: RevertDialogState, preview: UndoPreview) {
    await api.undoRevert(d.sessionId, {
      revertId: preview.revertId,
      files: d.filesOn ? choices(preview.files, d.ticks) : [],
    });
    if (holdsMessage(readComposer(api, d.sessionId), preview.message)) {
      replaceComposer(api, d.sessionId, preview.replacedDraft ?? { text: "", attachments: [] });
    }
  }

  const submit = async () => {
    const d = dialog;
    if (!d?.preview || d.submitting) return;
    update(d.id, (now) => ({ ...now, submitting: true }));
    try {
      if (d.mode === "revert") await revert(d, d.preview as RevertPreview);
      else await undo(d, d.preview as UndoPreview);
      update(d.id, () => null);
    } catch (err) {
      if (err instanceof PlanChangedError) {
        const preview = err.preview as RevertPreview | UndoPreview;
        update(d.id, (now) => ({
          ...now,
          preview,
          ticks: carryTicks(d.preview!.files, now.ticks, preview.files),
          refreshed: now.refreshed + 1,
          submitting: false,
        }));
        return;
      }
      showToast(apiErrorText(err, d.mode === "revert" ? "Couldn't revert the chat." : "Couldn't undo the revert."));
      update(d.id, (now) => ({ ...now, submitting: false }));
    }
  };

  return {
    // A dialog opened on another chat is not shown in this one.
    dialog: dialog?.sessionId === sessionId ? dialog : null,
    openRevert,
    openUndo,
    close,
    setFilesOn,
    toggle,
    toggleAll,
    loadDiff,
    submit,
  };
}

export type RevertFlow = ReturnType<typeof useRevertFlow>;
