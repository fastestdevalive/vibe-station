import type { CommentThread, SentComments } from "@/api/types";
import { CommentRow } from "./CommentRows";
import { CommentThumb } from "./CommentThumb";
import { currentTarget, describeTarget } from "./describe";
import { threadStatus } from "./status";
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
  describe?: DescribeTarget;
  pictureUrl?: PictureUrl;
}

/** The sent message in the transcript. */
export function SentCommentsCard(p: SentCommentsCardProps) {
  return (
    <div className="cm-sent">
      {p.message ? <span className="cm-sent__msg">{p.message}</span> : null}
      {p.comments.items.map((item) => {
        const thread = p.threads.find((t) => t.id === item.threadId);
        return (
          <CommentRow
            key={item.messageId}
            number={item.number}
            state={thread ? threadStatus(thread).pin : "open"}
            label={(p.describe ?? describeTarget)(currentTarget(item))}
            text={item.text}
            thumb={<CommentThumb pictureId={item.pictureId} pictureUrl={p.pictureUrl} target={item.target} />}
            onOpen={thread ? () => p.onOpen(item.threadId) : undefined}
          />
        );
      })}
    </div>
  );
}
