import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { useCommentFocus } from "@/components/comments/data/commentFocus";
import {
  commentErrorText,
  useSurfaceBox,
  useSurfaceComments,
  type CommentSurface,
  type NewBox,
} from "@/components/comments/surface";
import { useScopeList, useCommentsListStore } from "@/components/comments/data/useCommentsListStore";
import { useWritingMark } from "@/components/comments/list/useListToggle";
import { showToast } from "@/lib/toast";
import type { VideoLocation } from "@/lib/videoFile";
import { markUploadFailures, PictureUploadError } from "./pictureUpload";
import { useBoxStill } from "./useBoxStill";
import { useOnline } from "./useOnline";
import type { VideoCommentProps } from "./useVideoComments";
import type { VideoSurface } from "./videoSurface";

export interface VideoCommentingArgs {
  api: ApiInstance;
  scope: FileScope;
  scopeId: string;
  location: VideoLocation;
  /** The chat's agent: a new comment is attached to it. */
  openedBy?: string;
  /**
   * This player selects the thread a comment card asks for (see `videoJump.ts`). Only the plain file view does: not a
   * chat, a diff tab or an artifact tab. Two plain views of one file would still race for it.
   */
  takesFocus?: boolean;
}

/** What the box says after a failed save, with the cause. */
const saveErrorText = (e: unknown) =>
  e instanceof PictureUploadError ? `Couldn’t upload the picture (${commentErrorText(e.reason, "check the connection")}). Add to try again.` : commentErrorText(e);

/** Stands in until the player has made its surface. */
const noSurface = (key: string): CommentSurface => ({
  kind: "video",
  key,
  hitTest: () => null,
  rectOf: () => null,
  targetFor: () => ({ kind: "video", key }),
  subscribe: () => () => undefined,
  reveal: () => undefined,
});

/** Everything between one video's threads and the kit's parts. */
export function useVideoCommenting({ api, scope, scopeId, location, openedBy, takesFocus }: VideoCommentingArgs) {
  const marked = useMemo(() => markUploadFailures(api), [api]);
  const commentScope = useMemo(() => ({ scopeKind: scope, scopeId }), [scope, scopeId]);
  const comments = useSurfaceComments(marked, commentScope, "video", location.key);
  const { threads, unfinished, wantedThread, clearWantedThread } = comments;
  const online = useOnline(api);
  const [surface, setSurface] = useState<VideoSurface | null>(null);
  const [placeholder] = useState(() => noSurface(location.key));
  const target = surface ?? placeholder;
  /** Boxes whose typed text left the screen, by thread id. */
  const abandoned = useRef(new Map<string, NewBox>());
  const box = useSurfaceBox(target, {
    onAbandon: (b) => {
      abandoned.current.set(b.threadId, b);
      unfinished.keep(b);
    },
  });
  const [active, setActiveState] = useState(false);
  const [playing, setPlayingState] = useState(false);
  const [failed, setFailed] = useState(false);
  const { showResolved } = useScopeList(scopeId);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ boxId: number; pick: NewBox["pick"]; text: string; upload: boolean } | null>(null);
  // Seeks and resizes move what `rectOf` answers: read it again, while there is a box to place.
  const [, setTick] = useState(0);
  const boxOpen = box.box !== null;
  useEffect(() => (boxOpen ? surface?.subscribe(() => setTick((n) => n + 1)) : undefined), [surface, boxOpen]);

  const newBox = box.box?.kind === "new" ? box.box : null;
  const openId = box.box?.kind === "thread" ? box.box.threadId : null;
  const open = threads.find((t) => t.id === openId);
  /** Counts replacements of the file under the player. */
  const [videoVersion, setVideoVersion] = useState(0);
  const still = useBoxStill(newBox, surface, videoVersion);
  // Both boxes show only on their own frame of a paused video. While a replaced file loads, or its still is being
  // redrawn, an open box stays where it was: unmounting it would lose focus and an edit in progress.
  const held = useRef<{ of: number | string; rect: DOMRect } | null>(null);
  const hold = !!surface?.loading() || (still.stale && still.pending);
  const place = (of: number | string, rect: DOMRect | null) => {
    if (rect) held.current = { of, rect };
    return rect ?? (hold && held.current?.of === of ? held.current.rect : null);
  };
  const newAnchor = newBox ? place(newBox.id, newBox.target ? target.rectOf({ target: newBox.target }) : (newBox.pick?.rect ?? null)) : null;
  // A comment whose frame can't be drawn again (resumed, or the file was replaced by a shorter one) still shows.
  const stranded = !!newBox && (!newBox.pick || still.stale) && still.missing;
  // On the failed card there is no frame to wait for: whatever is being written stays on screen.
  const showNew = !!newBox && (failed || (!playing && (!newBox.target || !!newAnchor || stranded)));
  const openAnchor = open ? place(open.id, target.rectOf(open)) : null;
  // A video that failed, or one now shorter than the comment's time, has no frame to anchor to: docked.
  const beyond = open?.target.kind === "video" && !!surface?.pastEnd(open.target.timeMs ?? 0);
  const showThread = !!open && !playing && (!!openAnchor || failed || beyond);

  const setActive = (on: boolean) => {
    setActiveState(on);
    // Commenting is on a still frame: pause, load if needed, snap to 0.1 s.
    if (on) void surface?.freeze?.();
    else box.abandon();
  };

  /** Playing turns Comment off. Typed text stays in its box (and on the timeline). */
  const setPlaying = (next: boolean) => {
    setPlayingState(next);
    if (!next) return;
    setActiveState(false);
    if (box.box?.kind === "thread" || (newBox && !newBox.text.trim())) box.close();
  };

  const select = (id: string) => {
    const thread = threads.find((t) => t.id === id);
    if (thread) target.reveal(thread);
    box.openThread(id);
  };

  // A comment card elsewhere asked for one of this video's threads.
  useEffect(() => {
    if (!takesFocus || !wantedThread || !(surface || failed)) return;
    if (wantedThread.resolvedAt) useCommentsListStore.getState().patch(scopeId, { showResolved: true });
    select(wantedThread.id);
    clearWantedThread();
    // `select` is new on every render; a request is taken once, when its thread and the player are there.
  }, [takesFocus, wantedThread, surface, failed]);

  // Typed text is in the shared store from the first letter, as on text surfaces.
  const { keep, discard: forget } = unfinished;
  useEffect(() => {
    if (!newBox?.target) return;
    if (!newBox.text.trim()) forget(newBox.threadId);
    else keep({ threadId: newBox.threadId, target: newBox.target, text: newBox.text, picture: still.picture });
  }, [newBox?.threadId, newBox?.target, newBox?.text, still.picture, keep, forget]);

  const latestBox = useRef(newBox);
  latestBox.current = newBox;
  const add = async (text: string, { withoutPicture = false } = {}) => {
    if (!newBox?.target || saving || still.pending) return;
    const { id: boxId, threadId, target: at } = newBox;
    setSaving(true);
    setSaveError(null);
    try {
      // Only what leaves the screen from here on counts as typed since Add.
      abandoned.current.delete(threadId);
      // Saved already (more was typed): `create` would hand back that thread as it is, so write its draft.
      if (threads.some((t) => t.id === threadId)) {
        await comments.actions.putDraft(threadId, text);
        forget(threadId);
      } else await comments.create({ id: threadId, target: at, text, picture: withoutPicture ? null : still.picture, openedBy });
      // Saving forgets the unsent entry: put back anything typed since Add.
      const open = latestBox.current?.threadId === threadId ? latestBox.current : null;
      const later = open ?? abandoned.current.get(threadId);
      if (later && later.text.trim() && later.text.trim() !== text) keep({ threadId, target: at, text: later.text, picture: still.picture });
      else if (open) box.close();
    } catch (e) {
      // The still is kept: adding again uploads it again.
      setSaveError({ boxId, pick: newBox.pick, text: saveErrorText(e), upload: e instanceof PictureUploadError });
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    if (newBox) drop(newBox.threadId);
    box.close();
  };

  const drop = (threadId: string) => {
    abandoned.current.delete(threadId);
    forget(threadId);
  };

  const resume = (id: string) => {
    const kept = unfinished.items.find((u) => u.id === id);
    if (!kept) return;
    setActiveState(true);
    // The kept still may be of a file since replaced: draw it again from what is shown.
    box.resume({ ...kept, picture: null });
  };

  // An unfinished comment asked for by the comment list.
  const toResume = useCommentFocus((s) => s.unfinishedId);
  useEffect(() => {
    if (!takesFocus || !surface || !toResume || useCommentFocus.getState().unfinishedId !== toResume) return;
    if (!unfinished.items.some((u) => u.id === toResume)) return;
    useCommentFocus.getState().resumeUnfinished(null);
    resume(toResume);
  }, [takesFocus, surface, toResume, unfinished.items]);

  useWritingMark(scopeId, newBox?.threadId);
  // A thread action failed.
  const { error, clearError } = comments;
  useEffect(() => {
    if (!error) return;
    showToast(error);
    clearError();
  }, [error, clearError]);

  // A failure is about one pick: a new one starts clean.
  const failure = saveError && saveError.boxId === newBox?.id && saveError.pick === newBox.pick ? saveError : null;

  const pendingTime = newBox?.text.trim() && newBox.target?.kind === "video" ? newBox.target.timeMs : undefined;
  const playerComments: VideoCommentProps = {
    key: location.key,
    pathKind: location.pathKind,
    openedBy,
    threads: threads.filter((t) => !t.resolvedAt || showResolved || t.id === openId || t.messages.some((m) => m.state !== "sent")),
    selectedId: openId,
    pendingTimeMs: pendingTime,
    onSelect: select,
    onSurface: setSurface,
  };

  return {
    surface,
    failed,
    setFailed,
    threads,
    // A box still open on its saved comment (more was typed) keeps that comment's number.
    nextNumber: threads.find((t) => t.id === newBox?.threadId)?.number ?? comments.nextNumber,
    active,
    setActive,
    setPlaying,
    showResolved,
    box,
    newBox: showNew ? newBox : null,
    newAnchor,
    stillPending: still.pending,
    noStill: still.missing,
    stillRetaken: still.retaken,
    fileChanged: () => setVideoVersion((n) => n + 1),
    openThread: showThread ? open : undefined,
    openAnchor,
    openId,
    select,
    add,
    saving,
    saveError: failure?.text,
    uploadFailed: !!failure?.upload,
    online,
    discard,
    unfinishedCount: unfinished.items.length,
    // The one being written is in its box.
    notFinished: unfinished.items.filter((u) => u.id !== newBox?.threadId),
    actions: comments.actions,
    playerComments,
  };
}

export type VideoCommenting = ReturnType<typeof useVideoCommenting>;
