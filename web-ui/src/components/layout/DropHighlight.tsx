/** The one drop target of a workspace: it moves and resizes to wherever the drag would land, instead of jumping. */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useDragState } from "@/components/dnd/AppDndProvider";
import { findDropHandler } from "@/components/dnd/types";
import { baseKey, type BaseRef } from "@/lib/baseLayout";
import { tileBox } from "@/lib/dropLanding";
import { fitTree } from "@/lib/fitTree";
import { HERE, STAYS } from "@/lib/tabPlacement";

interface Shown {
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
  side: string;
  /** Refused: nothing would happen, and the label says why. */
  bad: boolean;
  /** It was already on screen: move to the new place rather than appear there. */
  glide: boolean;
}

export function DropHighlight({ base, boxRef }: { base: BaseRef; boxRef: RefObject<HTMLDivElement | null> }) {
  const source = useDragState((s) => s.source);
  const target = useDragState((s) => s.target);
  const label = useDragState((s) => s.label);
  const allowed = useDragState((s) => s.allowed);
  const [shown, setShown] = useState<Shown | null>(null);
  const [on, setOn] = useState(false);
  const wasOn = useRef(false);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const mine = source && target?.kind === "pane" && baseKey(target.base) === baseKey(base) && (allowed || label);
    const el = mine ? box?.querySelector<HTMLElement>(`.base-group[data-group="${target.groupId}"]`) : null;
    // A split under a fullscreen one is not seen, and has nothing to mark.
    if (!mine || !box || !el || (box.querySelector(".pane-viewport-fullscreen") && !el.classList.contains("pane-viewport-fullscreen"))) {
      wasOn.current = false;
      setOn(false);
      return;
    }
    // A fullscreen split is fixed to the window, and so is its highlight.
    const full = el.classList.contains("pane-viewport-fullscreen");
    const whole = box.getBoundingClientRect();
    const origin = full ? { left: 0, top: 0 } : whole;
    const lands = allowed && !full ? findDropHandler(source, target)?.lands?.(source, target) : null;
    // Folded and widened to fit. Which splits fold is approximate: the workspace also weighs recent focus.
    const drawn = lands && (fitTree(lands.root, whole.width, whole.height, [lands.tile]).root ?? lands.root);
    let at = drawn && tileBox(drawn, lands!.tile, { left: whole.left, top: whole.top, width: whole.width, height: whole.height });
    const side = !allowed || label === HERE ? "center" : target.side;
    if (!at) {
      // No preview: half of the split under the pointer, or all of it.
      const r = el.getBoundingClientRect();
      at = { left: r.left, top: r.top, width: r.width, height: r.height };
      if (side === "left" || side === "right") at.width /= 2;
      if (side === "top" || side === "bottom") at.height /= 2;
      if (side === "right") at.left += at.width;
      if (side === "bottom") at.top += at.height;
    }
    const left = at.left - origin.left;
    const top = at.top - origin.top;
    const { width, height } = at;
    setShown({ left, top, width, height, label: label ?? "", side, bad: !allowed, glide: wasOn.current });
    wasOn.current = true;
    setOn(true);
  }, [base, boxRef, source, target, label, allowed]);

  if (!source || !shown) return null;
  const { left, top, width, height } = shown;
  return (
    <div
      className="base-drop"
      data-on={on ? "" : undefined}
      data-glide={shown.glide ? "" : undefined}
      data-side={shown.side}
      data-stays={shown.label === STAYS ? "" : undefined}
      data-bad={shown.bad ? "" : undefined}
      style={{ left, top, width, height }}
    >
      <span>{shown.label}</span>
    </div>
  );
}
