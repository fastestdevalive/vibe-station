import { memo } from "react";
import { Clock } from "lucide-react";
import type { Attachment, ReviewRecord, SentComments } from "@/api/types";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { parseDraftSegments } from "@/lib/mentions";
import { MentionChipView } from "@/components/mentions/MentionChipView";
import { FindText } from "./find/FindText";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { useStreamRevealFresh } from "./motion/useStreamReveal";
import { AttachmentChip } from "./AttachmentChip";
import { MessageActions } from "./MessageActions";
import { ReviewFooter } from "@/components/comments/legacy/ReviewFooter";
import { TurnComments } from "@/components/comments/chat/TurnComments";

interface TextMessageProps {
  role: "user" | "assistant";
  text: string;
  attachments?: Attachment[];
  /** Greyed-out pending (optimistic/queued) styling for user bubbles. */
  pending?: boolean;
  /** Optional repo-image resolution context, forwarded to markdown. */
  api?: ApiInstance | null;
  worktreeId?: string | null;
  scope?: FileScope;
  /** This user message was delivered by a scheduled send — tag it inside the bubble. */
  scheduled?: boolean;
  /** Row key from MessageList; keeps html card UI state across virtualized remounts. */
  rowKey?: string;
  /** Find-mark key prefix: the row's `MessageNav` anchor (`u:` / `a:`), so the
   *  ordinal walk resolves marks inside that anchor only. */
  findKeyPrefix?: string;
  /** ISO timestamp of the message (delivery time), shown in the user action row. */
  ts?: string;
  /** User: a queued/steering message — the row reads "Queued" instead of the time. */
  queued?: boolean;
  /** User: hide the copy/time row (cancelled rows). */
  noActions?: boolean;
  /** User bubbles: the comments this turn carried. */
  comments?: SentComments;
  /** User bubbles of old transcript rows: the review comments this turn carried (footer `N review comments · M files`). */
  review?: ReviewRecord;
  /** The footer's record came from parsing imported history: no stored snapshot, nothing to restore. */
  reviewParsed?: boolean;
  /** Session and turn of a sent bubble (`Restore to comments` needs both); assistant text uses the session for file links. */
  sessionId?: string;
  turnId?: string;
  /** User: the message's `logSeq`, and whether it was steered into a running turn (both decide its row icons). */
  seq?: number;
  steered?: boolean;
  /** Assistant only: this message is the live tail of an active turn, so its text is revealed at a steady pace (M11). */
  live?: boolean;
  /** Assistant only: working directory that relative file links resolve against first. */
  cwd?: string;
}

/**
 * A user or assistant text message. User messages render as a right-aligned
 * plain-text bubble; assistant messages render GFM markdown (streaming-tolerant,
 * raw-HTML off — Decision 9).
 */
export const TextMessage = memo(function TextMessage({ role, text, attachments, pending, api, worktreeId, scope, scheduled, rowKey, findKeyPrefix, ts, queued, noActions, review, comments, reviewParsed, sessionId, turnId, seq, steered, live = false, cwd }: TextMessageProps) {
  const isUser = role === "user";
  const streaming = live && !isUser;
  const { text: shownText, fresh } = useStreamRevealFresh(text, streaming, rowKey != null ? `a:${rowKey}` : undefined);
  // Copy = the text as sent (+ attachment names). A non-queued optimistic
  // `pending` bubble has no delivery time yet, so it shows none.
  const copyBody = isUser
    ? [text, attachments && attachments.length > 0 ? `Attachments: ${attachments.map((a) => a.name).join(", ")}` : ""]
        .filter((p) => p.length > 0)
        .join("\n\n")
    : "";
  return (
    <div
      className={`chat-msg chat-msg--${role}${pending ? " chat-msg--pending" : ""}`}
      data-role={role}
    >
      <div className={`chat-bubble chat-bubble--${role}`}>
        {isUser && (text.length > 0 || !(review || comments)) ? (
          // Phase 7B.10: a sent user message still carries the internal
          // `{/name args}` wire encoding (Decision 2) — never surface it.
          // Tokens render as a styled inline chip so the skill name and its
          // arguments read differently from the surrounding prose. No catalog
          // lookup is involved: a token IS a token, so what is highlighted
          // here can never drift from what the composer produced.
          <div className="chat-bubble__text">
            {parseDraftSegments(text).map((seg, i) =>
              seg.type === "mention" ? (
                <MentionChipView key={i} mention={seg.mention} />
              ) : seg.type === "text" ? (
                <span key={i}>
                  <FindText text={seg.text} keyPrefix={`${findKeyPrefix ?? rowKey ?? "u"}/${i}`} />
                </span>
              ) : (
                <span key={i} className="chat-msg-skill">
                  <span className="chat-msg-skill__name">/{seg.name}</span>
                  {seg.args.length > 0 ? (
                    <>
                      {/* A REAL space, not a CSS gap: an inline-flex container
                          drops whitespace-only nodes, so copying the bubble
                          would yield "/code-reviewhigh --fix". */}
                      {" "}
                      <span className="chat-msg-skill__args">{seg.args}</span>
                    </>
                  ) : null}
                </span>
              ),
            )}
          </div>
        ) : !isUser ? (
          <StreamingMarkdown source={shownText} api={api} worktreeId={worktreeId} scope={scope} renderHtml chatImages rowKey={rowKey} findKeyPrefix={findKeyPrefix} streaming={streaming} fresh={fresh} sessionId={sessionId} cwd={cwd} />
        ) : null}
        {attachments && attachments.length > 0 ? (
          <div className="chat-bubble__attachments">
            {attachments.map((a) => (
              <AttachmentChip key={a.id} attachment={a} />
            ))}
          </div>
        ) : null}
        {isUser && comments && api && sessionId ? (
          <TurnComments api={api} sessionId={sessionId} comments={comments} {...(turnId ? { turnId } : {})} />
        ) : null}
        {isUser && review ? (
          <ReviewFooter
            record={review}
            scopeId={worktreeId ?? null}
            api={api ?? null}
            {...(reviewParsed ? { parsed: true } : {})}
            {...(sessionId ? { sessionId } : {})}
            {...(turnId ? { turnId } : {})}
          />
        ) : null}
        {isUser && scheduled ? (
          <div className="chat-bubble__scheduled" title="This message was sent via schedule">
            <Clock size={11} aria-hidden />
            Scheduled
          </div>
        ) : null}
      </div>
      {isUser && !noActions ? (
        <MessageActions variant="user" text={copyBody} {...(pending || queued ? {} : { ts })} queued={!!queued} {...(turnId && !pending ? { turnId, seq, steered } : {})} />
      ) : null}
    </div>
  );
});
