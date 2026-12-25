import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { CommentThread } from "@/api/types";
import { formatTime, PinBadge } from "@/components/comments/surface";
import type { BufferedRange } from "./useVideoState";
import { nextThreadAtMark, timelineMarks, type TimelineMark } from "./comments/timelineMarks";
import { isCoarse } from "./useLongPressSpeed";
import { formatClock } from "./videoFormat";

export interface TimelineComments {
  /** The visible threads of this video (already filtered). */
  threads: CommentThread[];
  selectedId: string | null;
  /** Time of a comment being written; it gets its own mark while the playhead is elsewhere. */
  pendingTimeMs?: number;
  onSelect: (thread: CommentThread) => void;
}

interface VideoTimelineProps {
  time: number;
  duration: number;
  buffered: BufferedRange[];
  onSeek: (seconds: number) => void;
  /** Dragging pauses; releasing resumes what was playing. */
  onScrubStart: () => void;
  onScrubEnd: () => void;
  comments?: TimelineComments;
}

interface Tip {
  time: number;
  text?: string;
}

/** The timeline row: comment marks above, then the track (played, buffered). */
export function VideoTimeline({ time, duration, buffered, onSeek, onScrubStart, onScrubEnd, comments }: VideoTimelineProps) {
  const [tip, setTip] = useState<Tip | null>(null);
  const dragging = useRef(false);
  const pct = (seconds: number) => (duration > 0 ? Math.min(100, Math.max(0, (seconds / duration) * 100)) : 0);

  const timeAt = (e: PointerEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return r.width > 0 ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * duration : 0;
  };
  const endDrag = () => {
    if (!dragging.current) return;
    dragging.current = false;
    setTip(null);
    onScrubEnd();
  };

  return (
    <span className="video-player__timeline">
      {tip ? (
        <span className="video-player__tip" style={{ left: `${pct(tip.time)}%`, transform: `translateX(-${pct(tip.time)}%)` }} aria-hidden>
          <b>{tip.text ? formatTime(tip.time * 1000) : formatClock(tip.time)}</b>
          {tip.text}
        </span>
      ) : null}
      {comments ? <Marks {...comments} time={time} duration={duration} onSeek={onSeek} onTip={setTip} /> : null}
      <span
        className="video-player__track"
        role="slider"
        tabIndex={0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={duration || 0}
        aria-valuenow={Number(time.toFixed(1))}
        aria-valuetext={formatTime(time * 1000)}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          dragging.current = true;
          onScrubStart();
          onSeek(timeAt(e));
        }}
        onPointerMove={(e) => {
          if (dragging.current) onSeek(timeAt(e));
          if (duration > 0) setTip({ time: timeAt(e) });
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => !dragging.current && setTip(null)}
      >
        <span className="video-player__rail">
          {buffered.map((r) => (
            <span key={r.start} className="video-player__buffered" style={{ left: `${pct(r.start)}%`, width: `${pct(r.end) - pct(r.start)}%` }} />
          ))}
          <span className="video-player__fill" style={{ width: `${pct(time)}%` }} />
        </span>
      </span>
    </span>
  );
}

type MarksProps = TimelineComments & { time: number; duration: number; onSeek: (s: number) => void; onTip: (tip: Tip | null) => void };

function Marks({ threads, selectedId, pendingTimeMs, onSelect, time, duration, onSeek, onTip }: MarksProps) {
  const row = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const el = row.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth || 600));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const marks = timelineMarks(threads, duration, width, isCoarse() ? 36 : 26);
  const pending = pendingTimeMs != null && duration > 0 && Math.abs(pendingTimeMs / 1000 - time) >= 0.35 ? pendingTimeMs / 1000 : null;
  return (
    <span ref={row} className="video-player__marks">
      {marks.map((mark) => (
        <Mark key={mark.lead.id} mark={mark} left={(mark.time / duration) * 100} selected={mark.times.some((t) => t.threads.some((th) => th.id === selectedId))} onTip={onTip} onClick={() => onSelect(nextThreadAtMark(mark, selectedId, time))} />
      ))}
      {pending != null ? (
        <button type="button" className="video-player__mark" style={{ left: `${(pending / duration) * 100}%` }} aria-label={`Unfinished comment at ${formatTime(pending * 1000)}`} onClick={() => onSeek(pending)}>
          <PinBadge state="unfinished" />
        </button>
      ) : null}
    </span>
  );
}

function Mark({ mark, left, selected, onClick, onTip }: { mark: TimelineMark; left: number; selected: boolean; onClick: () => void; onTip: (tip: Tip | null) => void }) {
  const first = mark.times[0]!.time;
  return (
    <button
      type="button"
      className={`video-player__mark video-player__mark--${mark.state}${selected ? " video-player__mark--current" : ""}`}
      style={{ left: `${left}%` }}
      aria-label={`${formatTime(first * 1000)}, ${mark.count} comment${mark.count === 1 ? "" : "s"}`}
      aria-current={selected || undefined}
      onClick={onClick}
      onPointerEnter={(e) => e.pointerType === "mouse" && onTip({ time: first, text: mark.lead.messages[0]?.text })}
      onPointerLeave={() => onTip(null)}
    >
      <PinBadge state={mark.state === "replied" || mark.state === "resolved" ? mark.state : "open"} number={mark.lead.number} />
      {mark.count > 1 ? <em>+{mark.count - 1}</em> : null}
    </button>
  );
}
