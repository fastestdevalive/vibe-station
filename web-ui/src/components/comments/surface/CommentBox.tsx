import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, WifiOff, X } from "lucide-react";
import { isMac, submitKeys } from "./platform";
import { useIsMobile } from "@/hooks/useIsMobile";
import { registerEscapeLayer } from "@/lib/escapeLayers";
import { returnToRow } from "../data/useCommentsListStore";
import { PinBadge } from "./Pin";
import { placeBox, BOX_WIDTH, type Placement } from "./placement";
import { toLocal } from "./rects";
import { isSubmitKey, ThreadCard, type ThreadCardProps } from "./ThreadCard";
import type { TargetLabel } from "./types";
import "./box.css";

const UNPLACED: Placement = { x: 0, y: 0, side: "below" };

interface Common {
  /** The target in client pixels; `null` docks the box. */
  anchor: DOMRect | null;
}

/** Move the pick to the element around or inside it, as Alt+Up / Alt+Down do while picking. In the text field the
 *  keys work too, except on a Mac: Option+Up / Down move by paragraph there. */
export interface BoxNesting {
  onParent(): void;
  onChild(): void;
  /** Nothing around it: the up button is off. */
  atOutermost?: boolean;
  /** Nothing inside it: the down button is off. */
  atInnermost?: boolean;
}

export interface WriteBoxProps extends Common {
  mode: "write";
  number: number;
  label: TargetLabel;
  /** `NewBox.text`: read on mount (key the box by `NewBox.id`). */
  initialText?: string;
  /** Every change, so unsent text can be kept (`useSurfaceBox.setText`). */
  onTextChange?(text: string): void;
  onSubmit(text: string): void;
  /** Closed with the text given up (Cancel or Esc, confirmed when there was text). Close after `onSubmit` yourself,
   *  only once it was saved. */
  onCancel(): void;
  /** Add waits (target still being worked out, offline). */
  busy?: boolean;
  /** "No screenshot", a failed pick or save. */
  warning?: string;
  /** Says so and makes Add wait. */
  offline?: boolean;
  /** Absent = no up / down buttons. */
  nesting?: BoxNesting;
}

export interface ThreadBoxProps extends Common, Omit<ThreadCardProps, "selected" | "onSelect"> {
  mode: "thread";
  onClose(): void;
}

export type CommentBoxProps = WriteBoxProps | ThreadBoxProps;

/**
 * The one comment box, for writing and for reading a thread: 320px beside the target (below, above, right,
 * left), never on it, else docked at the bottom. Render it as a child of the tab's frame (`.cm-frame`), after
 * the stage that holds the content, so docking shortens the content.
 */
export function CommentBox(props: CommentBoxProps) {
  const ref = useRef<HTMLDivElement>(null);
  const phone = useIsMobile();
  // Floats until measured: laid out docked even once, it would shorten the content, and what is read then (the
  // anchor, the outline, the pins) stays wrong when the box floats and the content is back at its old size.
  const [place, setPlace] = useState<Placement | null>(() => (props.anchor && !phone ? UNPLACED : null));
  /**
   * The width it docked at. Once docked stay docked: docking resizes the content, moving the anchor or, where the
   * frame is only as tall as its content (video), the height the placement is judged against.
   */
  const docked = useRef<number | null>(null);
  const { anchor } = props;
  /** Esc inside the box; the body that is shown sets it. */
  const esc = useRef<() => void>(() => {});
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  const [from] = useState(() => (props.mode === "thread" ? { scopeId: props.thread.scopeId, id: props.thread.id } : null));
  // Into the box on open (unless a field in it already has it), back where you were on close.
  useEffect(() => {
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    const unregister = registerEscapeLayer("comment-box", () => esc.current(), () => ref.current?.parentElement ?? null);
    return () => {
      unregister();
      if (document.activeElement !== document.body && !el?.contains(document.activeElement)) return;
      // Back to the list row it was opened from, if the list is still open.
      if (!from || !returnToRow(from.scopeId, from.id)) before?.focus?.({ preventScroll: true });
    };
  }, [before, from]);

  useLayoutEffect(() => {
    const el = ref.current;
    const frame = el?.parentElement;
    if (!el || !frame) return;
    const measure = () => {
      const f = frame.getBoundingClientRect();
      const width = Math.round(f.width);
      let next: Placement | null = null;
      if (!phone && anchor && docked.current !== width) {
        next = placeBox(toLocal(anchor, f), { w: BOX_WIDTH, h: el.offsetHeight }, { w: f.width, h: f.height });
        if (!next) docked.current = width;
      }
      setPlace((cur) => (cur?.x === next?.x && cur?.y === next?.y && cur?.side === next?.side ? cur : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(frame);
    ro.observe(el);
    return () => ro.disconnect();
  }, [anchor, phone]);

  return (
    <div
      ref={ref}
      className={`cm-pop cm-pop--${props.mode}${place ? " cm-pop--float" : ""}`}
      data-side={place?.side ?? "docked"}
      style={place ? { left: place.x, top: place.y } : undefined}
      role="dialog"
      aria-label={props.mode === "thread" ? `Comment ${props.thread.number}` : "New comment"}
      tabIndex={-1}
      onKeyDown={(e) => {
        // A field inside that used the key stops it before it gets here.
        if (e.key !== "Escape" || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        esc.current();
      }}
    >
      {props.mode === "write" ? <WriteBody {...props} esc={esc} /> : <ThreadBody {...props} esc={esc} />}
    </div>
  );
}

type EscRef = { esc: React.RefObject<() => void> };

function WriteBody(p: WriteBoxProps & EscRef) {
  const [text, setText] = useState(p.initialText ?? "");
  const [asking, setAsking] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const waits = p.busy || p.offline;
  const altKeys = !isMac();
  const cancel = () => (text.trim() ? setAsking(true) : p.onCancel());
  const submit = () => {
    if (text.trim() && !waits) p.onSubmit(text.trim());
  };
  p.esc.current = cancel;
  const focus = () => field.current?.focus({ preventScroll: true });
  useEffect(focus, []);
  const keep = () => {
    setAsking(false);
    focus();
  };

  return (
    <>
      <div className="cm-pop__hd">
        <PinBadge state="open" number={p.number} />
        <b>{p.label.name}</b>
        <span className="cm-pop__detail">{p.label.detail}</span>
        {p.nesting ? (
          <span className="cm-pop__nest">
            <button
              type="button"
              className="cm-ib"
              aria-label="Comment on the containing element"
              title={altKeys ? "Containing element (Alt+Up)" : "Containing element"}
              disabled={p.nesting.atOutermost}
              onClick={() => {
                p.nesting?.onParent();
                focus();
              }}
            >
              <ArrowUp size={14} />
            </button>
            <button
              type="button"
              className="cm-ib"
              aria-label="Comment on the inner element"
              title={altKeys ? "Inner element (Alt+Down)" : "Inner element"}
              disabled={p.nesting.atInnermost}
              onClick={() => {
                p.nesting?.onChild();
                focus();
              }}
            >
              <ArrowDown size={14} />
            </button>
          </span>
        ) : null}
      </div>
      {p.label.place ? <div className="cm-pop__place">{p.label.place}</div> : null}
      <textarea
        ref={field}
        className="cm-ta"
        placeholder="Comment for the agent…"
        aria-label={`New comment on ${p.label.name}`}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setAsking(false);
          p.onTextChange?.(e.target.value);
        }}
        onKeyDown={(e) => {
          if (isSubmitKey(e)) {
            e.preventDefault();
            submit();
            return;
          }
          const nest = p.nesting;
          if (!nest || !altKeys || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          if (e.key === "ArrowUp") {
            if (!nest.atOutermost) nest.onParent();
          } else if (!nest.atInnermost) nest.onChild();
        }}
      />
      <div className="cm-pop__row">
        {asking ? (
          <>
            <span className="cm-pop__q">Discard this comment?</span>
            <button type="button" className="cm-btn" onClick={keep}>
              Keep
            </button>
            <button type="button" className="cm-btn cm-btn--danger" onClick={p.onCancel}>
              Discard
            </button>
          </>
        ) : (
          <>
            {p.offline ? (
              <span className="cm-pop__q cm-pop__q--warn" role="status">
                <WifiOff size={12} aria-hidden="true" /> You are offline. Your text is kept here.
              </span>
            ) : p.warning ? (
              <span className="cm-pop__q cm-pop__q--warn" role="status">
                {p.warning}
              </span>
            ) : (
              <span className="cm-pop__q cm-pop__hint">{submitKeys()} to add</span>
            )}
            <button type="button" className="cm-btn cm-btn--ghost" title="Esc" onClick={cancel}>
              Cancel
            </button>
            <button type="button" className="cm-btn cm-btn--primary" disabled={waits || !text.trim()} onClick={submit}>
              Add comment
            </button>
          </>
        )}
      </div>
    </>
  );
}

function ThreadBody({ esc, onClose, thread, actions, missing, agentOf, describe, pictureUrl }: ThreadBoxProps & EscRef) {
  esc.current = onClose;
  return (
    <>
      <ThreadCard {...{ thread, actions, missing, agentOf, describe, pictureUrl }} selected />
      <button type="button" className="cm-ib cm-pop__x" aria-label="Close" title="Close (Esc)" onClick={onClose}>
        <X size={14} />
      </button>
    </>
  );
}
