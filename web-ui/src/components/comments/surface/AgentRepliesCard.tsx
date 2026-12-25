import { useLayoutEffect, useRef, useState } from "react";
import { Check, CornerDownRight } from "lucide-react";
import type { CommentThread } from "@/api/types";
import { showInvisibles } from "../visibleText";
import { CommentThumb } from "./CommentThumb";
import { currentTarget, describeTarget } from "./describe";
import { PinBadge } from "./Pin";
import { submitReply, useReplyText } from "./replyText";
import { threadStatus } from "./status";
import { isSubmitKey } from "./ThreadCard";
import { turnReplies, type ReplyState, type TurnReply } from "./turnReplies";
import type { DescribeTarget, PictureUrl } from "./types";
import "./rows.css";

export interface AgentRepliesCardProps {
  threads: readonly CommentThread[];
  /** The agent and the turn the card is for. */
  sessionId: string;
  turnId: string;
  onOpen(threadId: string): void;
  /** Saves a draft reply; it goes out with the next send. */
  onReply(threadId: string, text: string): Promise<unknown>;
  describe?: DescribeTarget;
  pictureUrl?: PictureUrl;
}

const WORD: Record<ReplyState, string> = { resolved: "Resolved", reopened: "Reopened", replied: "Replied", open: "Open" };
const SHOWN = 3;

/** One card per turn, under the agent's text. Renders nothing when the turn answered no comment. */
export function AgentRepliesCard(p: AgentRepliesCardProps) {
  const [all, setAll] = useState(false);
  const replies = turnReplies(p.threads, p.sessionId, p.turnId);
  if (!replies.length) return null;
  const shown = all || replies.length <= SHOWN + 1 ? replies : replies.slice(0, SHOWN);
  return (
    <section className="cm-rc" aria-label={`Replies to ${replies.length} comment${replies.length === 1 ? "" : "s"}`}>
      {shown.map((r) => (
        <ReplyItem key={r.thread.id} reply={r} {...p} />
      ))}
      {shown.length < replies.length ? (
        <button type="button" className="cm-btn cm-btn--link cm-rc__more" onClick={() => setAll(true)}>
          Show {replies.length - shown.length} more
        </button>
      ) : null}
    </section>
  );
}

/** One line, and whether that hides anything (a longer answer, or one with line breaks). */
function useOneLine(text: string | undefined) {
  const ref = useRef<HTMLSpanElement>(null);
  const [full, setFull] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || full) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, full]);
  return { ref, full, cut, toggle: () => setFull((v) => !v) };
}

function ReplyItem({ reply: r, ...p }: AgentRepliesCardProps & { reply: TurnReply }) {
  const [writing, setWriting] = useState(false);
  const [text, setText] = useReplyText(r.thread.id);
  const [failed, setFailed] = useState(false);
  const t = r.thread;
  const answer = useOneLine(r.answer);
  const label = (p.describe ?? describeTarget)(currentTarget(t));
  const add = async () => {
    if (!text.trim()) return;
    const ok = await submitReply(t.id, (v) => p.onReply(t.id, v));
    setFailed(!ok);
    if (ok) setWriting(false);
  };
  // Words typed elsewhere for this thread open the field here too.
  const open = (writing || !!text) && !r.unsent && r.state !== "resolved";
  return (
    <div className="cm-rc__it">
      <button type="button" className="cm-row cm-row--top" onClick={() => p.onOpen(t.id)}>
        <CommentThumb pictureId={t.pictureId} pictureUrl={p.pictureUrl} target={t.target} />
        <PinBadge state={threadStatus(t).pin} number={t.number} />
        <span className="cm-row__t">
          <span className="cm-row__l1">
            <b>{label.name}</b> {label.detail}
            <span className="cm-row__src">{label.place}</span>
          </span>
          <span className="cm-rc__q">{showInvisibles(r.question)}</span>
          {r.answer ? (
            <span ref={answer.ref} className={`cm-rc__answer${answer.full ? "" : " cm-rc__answer--short"}`}>
              {showInvisibles(r.answer)}
            </span>
          ) : null}
        </span>
      </button>
      <div className="cm-rc__ft">
        <span className="cm-rc__state">
          {r.state === "resolved" ? <Check size={12} aria-hidden="true" /> : null}
          {r.state === "replied" ? <CornerDownRight size={12} aria-hidden="true" /> : null}
          {WORD[r.state]}
        </span>
        {answer.cut ? (
          <button type="button" className="cm-btn cm-btn--link" aria-expanded={answer.full} onClick={answer.toggle}>
            {answer.full ? "Show less" : "Show more"}
          </button>
        ) : null}
        {r.unsent ? (
          <span className="cm-rc__draft">Your reply is not {r.unsent.attachedTo || r.unsent.sendId ? "sent yet" : "attached"}</span>
        ) : (r.state === "replied" || r.state === "reopened") && !open ? (
          <button type="button" className="cm-btn cm-btn--link cm-rc__reply" onClick={() => setWriting(true)}>
            Reply
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="cm-rbox cm-rc__box">
          <textarea
            className="cm-ta cm-ta--one"
            rows={1}
            // Only when Reply was pressed here: words typed in the box or the list open it too.
            autoFocus={writing}
            placeholder="Reply…"
            aria-label={`Reply to comment ${t.number}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (isSubmitKey(e)) void add();
              if (e.key === "Escape" && !text) setWriting(false);
            }}
          />
          <button type="button" className="cm-btn" title="Goes out with your next send" disabled={!text.trim()} onClick={() => void add()}>
            Add reply
          </button>
          {failed ? (
            <span className="cm-rbox__error" role="alert">
              Couldn’t save. Try again.
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
