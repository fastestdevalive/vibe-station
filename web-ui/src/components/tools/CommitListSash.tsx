import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useWorkspaceStore } from "@/hooks/useStore";

const MIN_LIST_W = 120;
/** What a drag leaves the diff. */
const MIN_DIFF_W = 160;
const KEY_STEP = 16;

/** The commit tab's file list width: remembered per checkout; `undefined` until it is first resized. */
export function useCommitListWidth(id: string) {
  const saved = useWorkspaceStore((s) => s.listSizeByContext[`${id}|commit`]?.w);
  const [dragged, setDragged] = useState<number | null>(null);
  return {
    width: dragged ?? saved,
    preview: setDragged,
    save: (w: number) => {
      useWorkspaceStore.getState().setListSize(id, "commit", { w });
      setDragged(null);
    },
  };
}

/** The divider between a commit's file list and its diff. */
export function CommitListSash({ list }: { list: ReturnType<typeof useCommitListWidth> }) {
  const start = useRef<{ x: number; width: number; room: number } | null>(null);
  const measure = (sash: HTMLElement, x: number) => ({
    x,
    width: sash.previousElementSibling!.getBoundingClientRect().width,
    room: sash.parentElement!.getBoundingClientRect().width,
  });
  const clamp = (w: number, room: number) => Math.round(Math.max(MIN_LIST_W, Math.min(w, room - MIN_DIFF_W)));
  const at = (x: number) => clamp(start.current!.width + x - start.current!.x, start.current!.room);
  const end = (e: PointerEvent) => {
    if (!start.current) return;
    // A press that never moved keeps the default.
    if (e.clientX !== start.current.x) list.save(at(e.clientX));
    else list.preview(null);
    start.current = null;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const now = measure(e.currentTarget, 0);
    list.save(clamp(now.width + (e.key === "ArrowLeft" ? -KEY_STEP : KEY_STEP), now.room));
  };
  return (
    <div
      className="tools-commit__sash"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize commit file list"
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        start.current = measure(e.currentTarget, e.clientX);
      }}
      onPointerMove={(e) => {
        if (start.current) list.preview(at(e.clientX));
      }}
      onPointerUp={end}
      // Its position is not to be trusted: dropped, not saved.
      onPointerCancel={() => {
        start.current = null;
        list.preview(null);
      }}
      onKeyDown={onKeyDown}
    />
  );
}
