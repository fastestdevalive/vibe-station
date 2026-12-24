import { ThreadCard } from "../surface/ThreadCard";
import { rowKey, type RowSide, type SurfaceComments } from "./rowIndex";
import type { TextCommentsValue } from "./TextCommentsContext";

/** Rows live inside `<pre>`s whose own pointer handlers (LSP hover / go-to-definition) must not see the card. */
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

interface CommentRowStackProps {
  surface: TextCommentsValue;
  view: SurfaceComments;
  side: RowSide;
  n: number;
}

/** The thread cards under a commented row (diff and code surfaces; rendered markdown opens the box). */
export function CommentRowStack({ surface, view, side, n }: CommentRowStackProps) {
  const key = rowKey(side, n);
  const ending = view.ends.get(key);
  if (!ending?.length) return null;
  return (
    <div
      className="comment-rowstack"
      data-comment-rowstack={key}
      onClick={stop}
      onMouseDown={stop}
      onMouseUp={stop}
      onMouseMove={stop}
      onPointerMove={stop}
      onPointerEnter={stop}
      onPointerLeave={stop}
      onCopy={stop}
    >
      {ending.map((c) => {
        const thread = surface.threads.find((t) => t.id === c.id);
        return thread ? (
          <div key={c.id} data-comment-card={c.id}>
            <ThreadCard
              thread={thread}
              actions={surface.actions}
              selected={surface.activeId === c.id}
              onSelect={surface.select}
              agentOf={surface.agentOf}
              pictureUrl={surface.pictureUrl}
            />
          </div>
        ) : null;
      })}
    </div>
  );
}
