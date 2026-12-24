import { useCallback, useRef, type CSSProperties } from "react";
import type { PinPlacement } from "./pinGeometry";
import type { PinTarget } from "./pinMeasurer";
import { PinBadge } from "../surface/Pin";
import { nextInMark } from "../surface/pins";

interface PinGutterProps {
  placements: readonly PinPlacement[];
  /** The host's pin targets (member data by id; a placement may outlive a removed target by one frame). */
  targets: readonly PinTarget[];
  /** Code / diff: open the comment's card. Omitted for markdown (its delegated click handles pins). */
  onOpen?: (id: string, el: HTMLElement) => void;
  /** Code view only: registers the stack so its horizontal offset follows the scroll position. */
  trackStack?: (el: HTMLElement) => () => void;
}

function PinStack({
  placement,
  members,
  onOpen,
  trackStack,
}: {
  placement: PinPlacement;
  members: PinTarget[];
  onOpen?: PinGutterProps["onOpen"];
  trackStack?: PinGutterProps["trackStack"];
}) {
  const untrack = useRef<(() => void) | null>(null);
  const ref = useCallback(
    (el: HTMLElement | null) => {
      untrack.current?.();
      untrack.current = el && trackStack ? trackStack(el) : null;
    },
    [trackStack],
  );
  const real = members.filter((m) => !m.draft);
  const more = real.length - 1;
  const current = real.findIndex((m) => m.active);
  /** Each press on a joined pin opens the next one. */
  const next = current >= 0 ? nextInMark(real, current) : real[0];
  const shown = current >= 0 ? real[current]! : real[0];
  return (
    <div
      ref={ref}
      className="comment-pin-stack"
      data-comment-stack=""
      data-comment-ignore=""
      data-comment-ids={real.map((m) => m.id).join(" ")}
      style={{ "--top": `${placement.top}px` } as CSSProperties}
    >
      {shown && next ? (
        <button
          type="button"
          className={`comment-pin${shown.outdated ? " comment-pin--outdated" : ""}${current >= 0 ? " comment-pin--active" : ""}`}
          data-comment-pin={next.id}
          data-pin={shown.pin}
          aria-label={more ? `${shown.label}, and ${more} more here` : shown.label}
          aria-current={current >= 0 ? "true" : undefined}
          onMouseDown={onOpen ? (e) => e.stopPropagation() : undefined}
          onClick={
            onOpen
              ? (e) => {
                  e.stopPropagation();
                  onOpen(next.id, e.currentTarget);
                }
              : undefined
          }
        >
          <PinBadge state={shown.state ?? "open"} number={shown.pin} />
          {more ? <span className="comment-pin__more">+{more}</span> : null}
        </button>
      ) : (
        <span className="comment-pin comment-pin--draft" aria-hidden="true" />
      )}
    </div>
  );
}

/**
 * The right-gutter pins of one host (a code / diff row, or the markdown container), at the tops the measurer
 * computed. Comments that share a visual line join into one kit pin ("1 +2"). The open box's draft pin is a
 * dashed, `aria-hidden` circle. Render AFTER the row / container text so the pin never joins the text corpus.
 */
export function PinGutter({ placements, targets, onOpen, trackStack }: PinGutterProps) {
  if (placements.length === 0) return null;
  const byId = new Map(targets.map((t) => [t.id, t]));
  return (
    <>
      {placements.map((p) => {
        const members = p.ids.map((id) => byId.get(id)).filter((m): m is PinTarget => !!m);
        return members.length ? <PinStack key={p.ids.join(" ")} placement={p} members={members} onOpen={onOpen} trackStack={trackStack} /> : null;
      })}
    </>
  );
}
