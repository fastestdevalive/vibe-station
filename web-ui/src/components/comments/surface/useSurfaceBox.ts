import { useCallback, useEffect, useRef, useState } from "react";
import type { CommentTarget } from "@/api/types";
import { randomId } from "@/lib/uuid";
import type { CommentSurface, SurfacePick } from "./types";

export interface NewBox {
  kind: "new";
  /** Stable while one comment is being written, also across re-picks. Use as the box's `key`. */
  id: number;
  /** The thread this comment will become: pass it to `create`, so a retry can't make a second one. */
  threadId: string;
  /** `null` on a resumed comment. */
  pick: SurfacePick | null;
  /** `null` while the surface is still working it out: Add waits. */
  target: CommentTarget | null;
  picture: Blob | null;
  /** The surface can capture and it failed ("No screenshot"). The comment can still be added. */
  noPicture: boolean;
  /** Freezing or finding the target failed. The text is kept; picking again retries. */
  error: string | null;
  /** What has been typed. */
  text: string;
}

export type OpenBox = NewBox | { kind: "thread"; threadId: string } | null;

export interface SurfaceBoxOptions {
  /** Typed text is about to leave the screen (another thread opened, `abandon`, another page): keep it. */
  onAbandon?(box: NewBox): void;
}

interface Held {
  surface: CommentSurface;
  ready: Promise<void>;
  done: boolean;
}

const PICK_FAILED = "Couldn’t read that. Pick it again.";

/**
 * Which box is open over one surface, the only owner of its freeze, and the freeze → capture → target order of
 * a new comment. It saves nothing: the caller creates the thread from `box.target`, `box.text` and
 * `box.picture`, then calls `close`.
 */
export function useSurfaceBox(surface: CommentSurface, options: SurfaceBoxOptions = {}) {
  const [box, setState] = useState<OpenBox>(null);
  const current = useRef<OpenBox>(null);
  const latest = useRef({ surface, options });
  latest.current = { surface, options };
  const held = useRef<Held | null>(null);
  const run = useRef(0);
  const nextId = useRef(0);
  /** The open new box's picture and target, settled even when the box is gone. */
  const reading = useRef<Promise<Pick<NewBox, "target" | "picture">> | null>(null);

  const set = useCallback((next: OpenBox) => {
    current.current = next;
    setState(next);
  }, []);

  const thaw = useCallback(() => {
    const h = held.current;
    if (!h) return;
    held.current = null;
    // Unfreeze after a pending freeze has landed, unless the surface was frozen again meanwhile.
    const unfreeze = () => {
      if (held.current?.surface !== h.surface) h.surface.unfreeze?.();
    };
    if (h.done) unfreeze();
    else void h.ready.then(unfreeze, () => {});
  }, []);

  /** Freezes once; stays frozen across re-picks. */
  const freeze = useCallback((): Promise<void> => {
    const s = latest.current.surface;
    if (held.current?.surface === s) return held.current.ready;
    thaw();
    const h: Held = { surface: s, done: false, ready: new Promise<void>((resolve) => resolve(s.freeze?.())) };
    held.current = h;
    h.ready.then(
      () => (h.done = true),
      () => {
        if (held.current === h) held.current = null;
      },
    );
    return h.ready;
  }, [thaw]);

  /** A pick that opened nothing. */
  const release = useCallback(() => {
    if (current.current?.kind !== "new") thaw();
  }, [thaw]);

  const patch = useCallback(
    (mine: number, p: Partial<NewBox>) => {
      const b = current.current;
      if (run.current === mine && b?.kind === "new") set({ ...b, ...p });
    },
    [set],
  );

  const close = useCallback(() => {
    run.current += 1;
    reading.current = null;
    thaw();
    set(null);
  }, [thaw, set]);

  /** Hands typed text to the caller, with its target once that is known. */
  const keep = useCallback(() => {
    const b = current.current;
    if (b?.kind !== "new" || !b.text.trim()) return;
    const { onAbandon } = latest.current.options;
    if (b.target || !reading.current) onAbandon?.(b);
    else void reading.current.then((r) => onAbandon?.({ ...b, ...r }));
  }, []);

  const abandon = useCallback(() => {
    keep();
    close();
  }, [keep, close]);

  const startNew = useCallback(
    (pick: SurfacePick) => {
      const s = latest.current.surface;
      const before = current.current;
      const mine = ++run.current;
      set({
        kind: "new",
        id: before?.kind === "new" ? before.id : ++nextId.current,
        threadId: before?.kind === "new" ? before.threadId : randomId(),
        text: before?.kind === "new" ? before.text : "",
        pick,
        target: null,
        picture: null,
        noPicture: false,
        error: null,
      });
      const ready = freeze();
      const work = (async () => {
        await ready;
        const picture = s.capture ? await s.capture().catch(() => null) : null;
        patch(mine, { picture, noPicture: !!s.capture && !picture });
        const target = await s.targetFor(pick);
        patch(mine, { target });
        return { target, picture };
      })();
      reading.current = work.catch(() => {
        patch(mine, { error: PICK_FAILED });
        return { target: null, picture: null };
      });
    },
    [freeze, patch, set],
  );

  /** Continues a "Not finished" comment. */
  const resume = useCallback(
    (kept: { target: CommentTarget; picture: Blob | null; text?: string; threadId?: string }) => {
      keep();
      const s = latest.current.surface;
      const mine = ++run.current;
      reading.current = null;
      s.reveal({ target: kept.target });
      set({
        kind: "new",
        id: ++nextId.current,
        threadId: kept.threadId ?? randomId(),
        pick: null,
        target: kept.target,
        picture: kept.picture,
        noPicture: false,
        error: null,
        text: kept.text ?? "",
      });
      void freeze().catch(() => patch(mine, { error: PICK_FAILED }));
    },
    [keep, freeze, patch, set],
  );

  const setText = useCallback(
    (text: string) => {
      const b = current.current;
      if (b?.kind === "new") set({ ...b, text });
    },
    [set],
  );

  const openThread = useCallback(
    (threadId: string) => {
      keep();
      run.current += 1;
      thaw();
      set({ kind: "thread", threadId });
    },
    [keep, thaw, set],
  );

  // Another page or device (or unmount): the box belonged to the old one.
  useEffect(() => abandon, [surface.key, abandon]);

  return { box, startNew, resume, setText, openThread, close, abandon, freeze, release };
}
