import type { ReactNode } from "react";
import { useScopeThreads } from "../data/commentSelectors";
import { useTextComments, type TextCommentsValue } from "./TextCommentsContext";
import { CommentList, CommentSendButton, CommentToggle, describeTarget, openCount, useCommentSend } from "../surface";

/** The list and its count show this tab's file only; Send still takes every attached comment. */
function ofThisTab(cs: TextCommentsValue) {
  return { threads: cs.threads.filter((t) => t.key === cs.path), unfinished: cs.unfinished.filter((u) => u.key === cs.path) };
}

/** The right end of the file's bar. */
export function CommentsToggleSlot() {
  const cs = useTextComments();
  if (!cs) return null;
  const { threads, unfinished } = ofThisTab(cs);
  const open = openCount(threads) + unfinished.length;
  return (
    <CommentToggle
      active={cs.commenting}
      onActiveChange={cs.setCommenting}
      openCount={open}
      hasComments={threads.length > 0 || unfinished.length > 0}
      listOpen={cs.listOpen}
      onListOpenChange={cs.setListOpen}
      disabled={!cs.enabled}
    />
  );
}

/** The content, with the comment list beside it (under it when narrow). The content never remounts. */
export function CommentsSplit({ children, noList }: { children: ReactNode; /** The content brings its own list. */ noList?: boolean }) {
  const cs = useTextComments();
  const tab = cs ? ofThisTab(cs) : null;
  return (
    <div className="cm-split">
      <div className="cm-split__row">
        <div className="cm-frame" ref={cs?.setFrameEl} data-commenting={cs?.commenting ? "" : undefined}>
          {children}
        </div>
        {cs?.listOpen && tab && !noList ? (
          <CommentList
            threads={tab.threads}
            actions={cs.actions}
            selectedId={cs.activeId}
            onSelect={cs.select}
            showResolved={cs.showResolved}
            onShowResolvedChange={cs.setShowResolved}
            onClose={() => cs.setListOpen(false)}
            notFinished={tab.unfinished.map((u) => ({ id: u.id, label: describeTarget(u.target), text: u.text }))}
            onResume={cs.resume}
            onDiscard={cs.discard}
            agentOf={cs.agentOf}
            pictureUrl={cs.pictureUrl}
            footer={
              <>
                {cs.error ? (
                  <div className="comment-list-error" role="alert">
                    {cs.error}
                    <button type="button" className="cm-btn cm-btn--link" onClick={() => cs.setError(null)}>
                      Dismiss
                    </button>
                  </div>
                ) : null}
                <Send cs={cs} />
              </>
            }
          />
        ) : null}
      </div>
    </div>
  );
}

/** The list's footer (its own component: the list mounts only while open). */
function Send({ cs }: { cs: TextCommentsValue }) {
  const send = useCommentSend(cs.api, { scopeKind: cs.scopeKind, scopeId: cs.scopeId });
  const all = useScopeThreads(cs.scopeId);
  // No footer when nothing is unsent (a delivery still waiting or failed, or an error, keeps it).
  if (!send.canCopy && !send.deliveries.length && !send.error) return null;
  // What Send takes: the drafts attached to its target; all of them when none is (a Terminal agent, or nobody yet).
  const drafts = all.filter((t) => t.messages.some((m) => m.state === "draft"));
  const attached = drafts.filter((t) => t.messages.some((m) => m.state === "draft" && m.attachedTo === send.target?.id));
  const going = attached.length ? attached : drafts;
  const away = going.filter((t) => t.key !== cs.path).sort((a, b) => a.number - b.number);
  return (
    <>
      {away.length ? (
        <div className="comment-list-scope">
          {going.length - away.length} here,{" "}
          <button type="button" className="cm-btn cm-btn--link" title="Show the first one" onClick={() => cs.select(away[0]!.id)}>
            {away.length} in other tabs
          </button>
        </div>
      ) : null}
      <CommentSendButton {...send} />
    </>
  );
}
