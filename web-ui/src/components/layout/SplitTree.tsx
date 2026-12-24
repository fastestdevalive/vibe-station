/**
 * The nested row/column splits of a base, with its own sashes over fractions (no react-resizable-panels: the daemon's
 * layout is the only size store). Splits are keyed by node id and groups by group id, so re-nesting never remounts a
 * group that stays.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useEventTargets } from "@/context/DemoEnv";
import { MIN_SPLIT_HEIGHT, MIN_SPLIT_WIDTH, minHeight, minWidth } from "@/lib/fitTree";
import type { LayoutNode, SplitNode } from "@/lib/tiling";

interface SplitTreeProps {
  root: LayoutNode;
  renderGroup: (groupId: string) => ReactNode;
  /** Once, when a sash is released. */
  onResize: (splitId: string, sizes: number[]) => void;
  /** Double-click on a sash. */
  onEven: (splitId: string) => void;
}

export function SplitTree({ root, ...rest }: SplitTreeProps) {
  return <Node node={root} {...rest} />;
}

function Node({ node, ...rest }: Omit<SplitTreeProps, "root"> & { node: LayoutNode }) {
  if (node.type === "leaf") return <>{rest.renderGroup(node.tileId)}</>;
  return <Split node={node} {...rest} />;
}

function Split({ node, renderGroup, onResize, onEven }: Omit<SplitTreeProps, "root"> & { node: SplitNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const { win } = useEventTargets();
  const [drag, setDrag] = useState<number[] | null>(null);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  const row = node.axis === "row";
  const sizes = drag && drag.length === node.children.length ? drag : node.sizes;

  const start = (index: number) => (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const box = ref.current?.getBoundingClientRect();
    const total = box ? (row ? box.width : box.height) : 0;
    if (total <= 0) return;
    const origin = row ? e.clientX : e.clientY;
    const from = node.sizes;
    const min = (child: LayoutNode) =>
      (row ? Math.max(MIN_SPLIT_WIDTH, minWidth(child)) : Math.max(MIN_SPLIT_HEIGHT, minHeight(child))) / total;
    const low = min(node.children[index]!) - from[index]!;
    const high = from[index + 1]! - min(node.children[index + 1]!);
    let next: number[] | null = null;
    const move = (ev: PointerEvent) => {
      if (low > high) return;
      const d = Math.min(high, Math.max(low, ((row ? ev.clientX : ev.clientY) - origin) / total));
      next = from.map((s, i) => (i === index ? s + d : i === index + 1 ? s - d : s));
      setDrag(next);
    };
    const up = () => {
      stop.current?.();
      setDrag(null);
      if (next) onResize(node.id, next);
    };
    stop.current = () => {
      win.removeEventListener("pointermove", move);
      win.removeEventListener("pointerup", up);
      win.removeEventListener("pointercancel", up);
      stop.current = null;
    };
    win.addEventListener("pointermove", move);
    win.addEventListener("pointerup", up);
    win.addEventListener("pointercancel", up);
  };

  return (
    <div ref={ref} className={`split split--${node.axis}`} data-dragging={drag ? "true" : undefined}>
      {node.children.flatMap((child, i) => [
        ...(i > 0
          ? [
              <div
                key={`sash-${child.id}`}
                className="split__sash"
                role="separator"
                aria-orientation={row ? "vertical" : "horizontal"}
                aria-label="Resize splits"
                onPointerDown={start(i - 1)}
                onDoubleClick={() => onEven(node.id)}
              />,
            ]
          : []),
        <div key={child.id} className="split__cell" style={{ flexGrow: sizes[i] ?? 1 }}>
          <Node node={child} renderGroup={renderGroup} onResize={onResize} onEven={onEven} />
        </div>,
      ])}
    </div>
  );
}
