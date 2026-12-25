import { useEffect, useMemo, useRef, type RefObject } from "react";
import type { CommentPathKind, CommentThread } from "@/api/types";
import type { TimelineComments } from "../VideoTimeline";
import { stepThread } from "./timelineMarks";
import { createVideoSurface, type VideoSurface, type VideoSurfaceOptions } from "./videoSurface";

/** What a comment-capable caller gives the player. The pins, box and list are the shared kit's, not the player's. */
export interface VideoCommentProps {
  key: string;
  pathKind: CommentPathKind;
  openedBy?: string;
  /** The visible threads of this video (already filtered). */
  threads: CommentThread[];
  selectedId: string | null;
  pendingTimeMs?: number;
  /** A mark was clicked or `[` / `]` pressed: go to the thread and open it. */
  onSelect: (threadId: string) => void;
  onSurface: (surface: VideoSurface) => void;
}

type PlayerHandles = Pick<VideoSurfaceOptions, "video" | "currentTime" | "load" | "seek"> & { host: RefObject<HTMLElement | null> };

export function useVideoComments(comments: VideoCommentProps | undefined, player: PlayerHandles) {
  // The surface lives as long as the player; it reads the latest handles through a ref.
  const latest = useRef(player);
  latest.current = player;
  const key = comments?.key;
  const pathKind = comments?.pathKind;
  const openedBy = comments?.openedBy;
  const surface = useMemo(
    () =>
      key === undefined || pathKind === undefined
        ? null
        : createVideoSurface({
            key,
            pathKind,
            openedBy,
            host: () => latest.current.host.current,
            video: () => latest.current.video(),
            currentTime: () => latest.current.currentTime(),
            load: () => latest.current.load(),
            seek: (s) => latest.current.seek(s),
          }),
    [key, pathKind, openedBy],
  );
  const onSurface = useRef(comments?.onSurface);
  onSurface.current = comments?.onSurface;
  useEffect(() => {
    if (surface) onSurface.current?.(surface);
  }, [surface]);

  const select = (thread: CommentThread) => comments?.onSelect(thread.id);
  const step = (direction: 1 | -1, currentTime: number) => {
    const next = comments && stepThread(comments.threads, comments.selectedId, currentTime, direction);
    if (next) select(next);
  };
  const timeline: TimelineComments | undefined =
    comments && { threads: comments.threads, selectedId: comments.selectedId, pendingTimeMs: comments.pendingTimeMs, onSelect: select };

  return { timeline, step };
}
