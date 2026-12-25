import { Fragment } from "react";
import type { CommentThread, SentComments } from "@/api/types";
import { CommentRow } from "./CommentRows";
import { CommentThumb } from "./CommentThumb";
import { currentTarget, describeTarget } from "./describe";
import { threadStatus, turnProgress } from "./status";
import { TurnProgressLine } from "./TurnProgressLine";
import { isRestorable } from "./turnReplies";
import type { DescribeTarget, PictureUrl } from "./types";
import "./rows.css";

export interface SentCommentsCardProps {
  /** The turn's `comments` field: self-contained. */
  comments: SentComments;
  /** Live threads, for each pin's state. */
  threads: readonly CommentThread[];
  /** The message typed with them. */
  message?: string;
  onOpen(threadId: string): void;
  /** "Restore to comments"; shown while a comment here is still unanswered. */
  onRestore?(): void;
  describe?: DescribeTarget;
  pictureUrl?: PictureUrl;
}

/** The sent message in the transcript. */
export function SentCommentsCard(p: SentCommentsCardProps) {
  const restorable = p.onRestore && p.comments.items.some((i) => isRestorable(i, p.threads));
  return (
    <div className="cm-sent">
      {p.message ? <span className="cm-sent__msg">{p.message}</span> : null}
      {p.comments.items.map((item) => {
        const thread = p.threads.find((t) => t.id === item.threadId);
        const progress = thread ? turnProgress(thread, item.messageId) : null;
        return (
          <Fragment key={item.messageId}>
            <CommentRow
              number={item.number}
              state={thread ? threadStatus(thread).pin : "open"}
              label={(p.describe ?? describeTarget)(currentTarget(item))}
              text={item.text}
              thumb={<CommentThumb pictureId={item.pictureId} pictureUrl={p.pictureUrl} target={item.target} />}
              onOpen={thread ? () => p.onOpen(item.threadId) : undefined}
            />
            {progress ? <TurnProgressLine progress={progress} /> : null}
          </Fragment>
        );
      })}
      {restorable ? (
        <button type="button" className="cm-btn cm-btn--link cm-sent__restore" title="Make them drafts again" onClick={p.onRestore}>
          Restore to comments
        </button>
      ) : null}
    </div>
  );
}
