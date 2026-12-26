import type { ReactNode } from "react";
import { useListToggle } from "../list/useListToggle";
import { useTextComments, type TextCommentsValue } from "./TextCommentsContext";
import { CommentToggle, openCount } from "../surface";

/** The count shows this tab's file only; the list it opens holds every comment. */
function ofThisTab(cs: TextCommentsValue) {
  return { threads: cs.threads.filter((t) => t.key === cs.path), unfinished: cs.unfinished.filter((u) => u.key === cs.path) };
}

/** The right end of the file's bar. */
export function CommentsToggleSlot() {
  const cs = useTextComments();
  return cs ? <Toggle cs={cs} /> : null;
}

function Toggle({ cs }: { cs: TextCommentsValue }) {
  const { threads, unfinished } = ofThisTab(cs);
  const { listOpen, setListOpen } = useListToggle(cs.scopeId, threads, unfinished);
  return (
    <CommentToggle
      active={cs.commenting}
      onActiveChange={cs.setCommenting}
      openCount={openCount(threads) + unfinished.length}
      hasComments={threads.length > 0 || unfinished.length > 0}
      listOpen={listOpen}
      onListOpenChange={setListOpen}
      disabled={!cs.enabled}
    />
  );
}

/** Where the box is placed. The content never remounts. */
export function CommentsSplit({ children }: { children: ReactNode }) {
  const cs = useTextComments();
  return (
    <div className="cm-split">
      <div className="cm-split__row">
        <div className="cm-frame" ref={cs?.setFrameEl} data-commenting={cs?.commenting ? "" : undefined}>
          {children}
        </div>
      </div>
    </div>
  );
}
