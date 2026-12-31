import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CommentTarget, CommentThread } from "@/api/types";
import { isTextTarget, marginPosition, mergePins, nextInMark, pinPosition } from "./pins";
import { PinBadge } from "./Pin";
import { isVisible, outlineBox, toLocal, type Box } from "./rects";
import { threadStatus } from "./status";
import type { CommentSurface, SurfacePick } from "./types";
import { usePicking } from "./usePicking";
import "./overlay.css";

export interface CommentLayerProps {
  surface: CommentSurface;
  /** This surface's threads. */
  threads: readonly CommentThread[];
  /** "Comment" is on. Off, only the pins take clicks. */
  active: boolean;
  onActiveChange?(active: boolean): void;
  openThreadId?: string | null;
  /** The box being written (`NewBox`'s `pick` and `target`) and its next number: outline and pin. */
  pending?: { pick: SurfacePick | null; target: CommentTarget | null; number: number } | null;
  /** Show resolved pins too (the list's "Resolved"). */
  showResolved?: boolean;
  onPick(pick: SurfacePick): void;
  /** At pointer-up, before the hit test (`useSurfaceBox.freeze`). */
  onPickStart?(): Promise<void> | void;
  /** A started pick opened nothing (`useSurfaceBox.release`). */
  onPickCancel?(): void;
  onOpenThread(threadId: string): void;
  /** Wheel or touch drag over the layer, at a client point: scrolling still reaches the content. */
  onScrollBy?(dx: number, dy: number, at: { x: number; y: number }): void;
}

/** Room a joined pin ("1 +2") needs right of its centre; with less it grows to the left. */
const JOINED_WIDTH = 44;

/**
 * Lies over the content (its positioned parent) and draws everything on it: the one outline, the name under
 * the pointer, the drag box and the pins.
 */
export function CommentLayer(props: CommentLayerProps) {
  const { surface, threads, active, openThreadId, pending, showResolved, onPick, onOpenThread, onScrollBy } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState({ x: 0, y: 0, w: 0, h: 0, tick: 0 });
  const [pointed, setPointed] = useState<string | null>(null);
  const { onPickStart, onPickCancel } = props;
  const { hover, drag, handlers, onWheel } = usePicking({ surface, active, onPick, onPickStart, onPickCancel, onScrollBy });
  const catcher = useRef<HTMLDivElement>(null);
  const keyboard = !!surface.step;
  /** Who had the keyboard before the catcher took it. */
  const before = useRef<HTMLElement | null>(null);
  // So Tab moves the outline as soon as "Comment" is on.
  useEffect(() => {
    const el = catcher.current;
    if (!el || !keyboard) return;
    if (active) {
      const had = document.activeElement;
      if (had !== el) before.current = had instanceof HTMLElement ? had : null;
      el.focus({ preventScroll: true });
      return;
    }
    // Off again: hand the keyboard back, or it falls to the page and the player stops hearing its keys.
    // Not to a device screen, which would keep the next C for itself.
    const back = before.current;
    before.current = null;
    const on = document.activeElement;
    if ((on === el || on === document.body) && back?.isConnected && !back.closest(".dv-dev"))
      back.focus({ preventScroll: true });
  }, [active, keyboard]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const r = el.getBoundingClientRect();
      setFrame((f) => ({ x: r.x, y: r.y, w: r.width, h: r.height, tick: f.tick + 1 }));
    };
    read();
    const stop = surface.subscribe(read);
    const ro = new ResizeObserver(read);
    ro.observe(el);
    window.addEventListener("resize", read);
    window.addEventListener("scroll", read, true);
    return () => {
      stop();
      ro.disconnect();
      window.removeEventListener("resize", read);
      window.removeEventListener("scroll", read, true);
    };
  }, [surface]);

  const { onActiveChange } = props;
  useEffect(() => {
    if (!active || !onActiveChange) return;
    const onKey = (e: KeyboardEvent) => {
      // An open box or menu takes Esc first.
      if (e.key !== "Escape" || e.defaultPrevented || pending || openThreadId) return;
      onActiveChange(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, onActiveChange, pending, openThreadId]);

  const local = (r: DOMRect): Box => toLocal(r, frame);

  const placed: { item: CommentThread; box: Box; gap: number; margin: boolean }[] = [];
  for (const t of threads) {
    if (t.resolvedAt && !showResolved && t.id !== openThreadId) continue;
    const r = surface.rectOf(t);
    if (r) placed.push({ item: t, box: local(r), gap: t.id === openThreadId ? 23 : 20, margin: isTextTarget(t.target) });
  }
  const marks = mergePins(placed, frame);
  const boxOf = (id: string) => placed.find((p) => p.item.id === id)?.box;

  const lines: Box[] = [];
  const dots: Box[] = [];
  const mark = (b: Box) => {
    if (!isVisible(b, frame)) return;
    if (b.w || b.h) lines.push(outlineBox(b, frame));
    else dots.push(b);
  };
  // The target once known follows the content; until then where it was picked.
  const pendingRect = pending ? (pending.target ? surface.rectOf({ target: pending.target }) : pending.pick?.rect) : null;
  const pendingBox = pendingRect ? local(pendingRect) : null;
  if (pendingBox) mark(pendingBox);
  const shown = openThreadId ? boxOf(openThreadId) : undefined;
  if (shown) mark(shown);
  if (pointed && pointed !== openThreadId) {
    const b = boxOf(pointed);
    if (b) mark(b);
  }
  if (drag) mark(local(drag));
  const pointing = active && !drag && hover;
  if (pointing) lines.push(hover.hit ? outlineBox(local(hover.hit.rect), frame) : { x: 3, y: 3, w: frame.w - 6, h: frame.h - 6 });
  const label = pointing && hover.hit ? { name: hover.hit.name, box: local(hover.hit.rect) } : null;
  const pendingText = !!pending?.target && isTextTarget(pending.target);
  const pendingPin =
    pendingBox && isVisible(pendingBox, frame)
      ? pendingText
        ? marginPosition(pendingBox, frame)
        : pinPosition(pendingBox, frame, 22, marks)
      : null;

  return (
    <div ref={ref} className={`cm-layer${active ? " cm-layer--on" : ""}`} data-testid="comment-layer" onWheel={onWheel}>
      {/* Catches clicks and drags while "Comment" is on; the pins sit above it. */}
      <div
        ref={catcher}
        className="cm-layer__catch"
        {...(active && keyboard ? { tabIndex: 0, role: "application", "aria-label": "Pick what to comment on" } : {})}
        {...handlers}
      />
      {lines.map((b, i) => (
        <span key={i} className="cm-ob" style={{ left: b.x, top: b.y, width: b.w, height: b.h }} />
      ))}
      {dots.map((b, i) => (
        <span key={i} className="cm-dot" style={{ left: b.x, top: b.y }} />
      ))}
      {label ? (
        <span
          className="cm-lab"
          style={{
            ...(label.box.x > frame.w * 0.55
              ? { right: Math.max(0, frame.w - label.box.x - label.box.w - 4) }
              : { left: Math.max(0, label.box.x - 4) }),
            top: label.box.y < 30 ? Math.min(frame.h - 24, label.box.y + label.box.h + 7) : label.box.y - 29,
          }}
        >
          <span>{label.name}</span>
        </span>
      ) : null}
      {marks.map((m) => {
        const openIndex = m.items.findIndex((t) => t.id === openThreadId);
        const top = m.items[Math.max(0, openIndex)]!;
        const state = threadStatus(top).pin;
        const many = m.items.length > 1;
        return (
          <button
            key={m.items[0]!.id}
            type="button"
            className={`cm-pin cm-pn--${state}${openIndex >= 0 ? " cm-pin--cur" : ""}${many ? " cm-pin--many" : ""}`}
            style={many && m.x + JOINED_WIDTH > frame.w ? { right: frame.w - m.x, top: m.y } : { left: m.x, top: m.y }}
            aria-label={
              many
                ? `${m.items.length} comments: ${m.items.map((t) => t.number).join(", ")}`
                : `Comment ${top.number}, ${state}: ${top.messages[0]?.text ?? ""}`
            }
            title={many ? `${m.items.length} comments here. Click again for the next.` : undefined}
            onClick={() => onOpenThread(nextInMark(m.items, openIndex).id)}
            onPointerEnter={() => setPointed(top.id)}
            onPointerLeave={() => setPointed(null)}
            onFocus={() => setPointed(top.id)}
            onBlur={() => setPointed(null)}
          >
            <PinBadge state={state} number={top.number} />
            {many ? <em>+{m.items.length - 1}</em> : null}
          </button>
        );
      })}
      {pendingPin ? (
        <span className="cm-pin cm-pin--cur cm-pin--new" style={{ left: pendingPin.x, top: pendingPin.y }}>
          <PinBadge state="open" number={pending!.number} />
        </span>
      ) : null}
    </div>
  );
}
