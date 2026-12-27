import { useEffect, useState, type KeyboardEvent } from "react";
import { Pencil, Trash2 } from "lucide-react";
import type { CommentThread } from "@/api/types";
import { useCommentFocus } from "../data/commentFocus";
import { returnToRow } from "../data/useCommentsListStore";
import { showInvisibles } from "../visibleText";
import { CommentThumb } from "./CommentThumb";
import { currentTarget, describeTarget } from "./describe";
import { PinBadge } from "./Pin";
import { submitReply, useReplyText } from "./replyText";
import { age, anchorNote, statusWord, threadStatus, turnProgress, isUnsent } from "./status";
import { TurnProgressLine } from "./TurnProgressLine";
import type { AgentOf, DescribeTarget, PictureUrl, ThreadActions } from "./types";
import "./card.css";

export interface ThreadCardProps {
  thread: CommentThread;
  actions: ThreadActions;
  /** Selected: the reply field shows. */
  selected?: boolean;
  onSelect?(threadId: string): void;
  /** The surface has no place for it now (`rectOf` returned null). */
  missing?: boolean;
  agentOf?: AgentOf;
  describe?: DescribeTarget;
  pictureUrl?: PictureUrl;
}

/** ⌘↵ / Ctrl+↵. */
export const isSubmitKey = (e: KeyboardEvent) => e.key === "Enter" && (e.metaKey || e.ctrlKey);

/** One thread, in the list and in the box: first comment, replies, and what can be done with it. */
export function ThreadCard(p: ThreadCardProps) {
  const { thread, actions, selected } = p;
  const { pin, unsent } = threadStatus(thread);
  const target = currentTarget(thread);
  const label = p.describe ? p.describe(target) : describeTarget(target, true);
  const [first, ...rest] = thread.messages;
  const [edit, setEdit] = useState<{ messageId: string; text: string } | null>(null);
  const [reply, setReply] = useReplyText(thread.id);
  const [failed, setFailed] = useState(false);
  /** Only a draft can be edited; once it is on its way the field closes. */
  const editing = edit && thread.messages.some((m) => m.id === edit.messageId && m.state === "draft") ? edit : null;
  const draftOnly = !!unsent && thread.messages.length === 1 && unsent.state === "draft";
  // "Edit" pressed on the comment's row in the list.
  const editId = useCommentFocus((s) => s.editId);
  useEffect(() => {
    if (editId !== thread.id) return;
    const draft = thread.messages.find((m) => m.state === "draft");
    if (draft) setEdit({ messageId: draft.id, text: draft.text });
    useCommentFocus.getState().requestEdit(null);
  }, [editId, thread]);
  const note = anchorNote(thread, !!p.missing);
  const word = statusWord(thread);
  const progress = turnProgress(thread);

  const saveEdit = async () => {
    if (!editing?.text.trim()) return;
    try {
      await actions.putDraft(thread.id, editing.text.trim());
    } catch {
      setFailed(true);
      return;
    }
    setFailed(false);
    setEdit(null);
  };
  const addReply = async () => {
    if (!reply.trim()) return;
    setFailed(!(await submitReply(thread.id, (t) => actions.putDraft(thread.id, t))));
  };
  const error = failed ? (
    <span className="cm-rbox__error" role="alert">
      Couldn’t save. Try again.
    </span>
  ) : null;

  const editor = (
    <div className="cm-rbox" onClick={(e) => e.stopPropagation()}>
      <textarea
        className="cm-ta"
        aria-label={`Edit comment ${thread.number}`}
        autoFocus
        value={editing?.text ?? ""}
        onChange={(e) => editing && setEdit({ ...editing, text: e.target.value })}
        onKeyDown={(e) => {
          if (isSubmitKey(e)) void saveEdit();
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setEdit(null);
          }
        }}
      />
      {error}
      <span className="cm-rbox__row">
        <button type="button" className="cm-btn cm-btn--ghost" onClick={() => setEdit(null)}>
          Cancel
        </button>
        <button type="button" className="cm-btn cm-btn--primary" onClick={() => void saveEdit()}>
          Save
        </button>
      </span>
    </div>
  );

  return (
    <article
      className={`cm-card cm-card--${pin}${selected ? " cm-card--cur" : ""}${unsent?.state === "sending" ? " cm-card--sending" : ""}`}
      aria-label={`Comment ${thread.number}, ${pin}`}
      tabIndex={0}
      onClick={() => p.onSelect?.(thread.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target === e.currentTarget) p.onSelect?.(thread.id);
        // Inline cards only: in a box, Esc closes the box (which goes back to the row itself).
        if (e.key === "Escape" && e.target === e.currentTarget && !e.currentTarget.closest(".cm-pop") && returnToRow(thread.scopeId, thread.id)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      <PinBadge state={pin} number={thread.number} />
      <div className="cm-card__body">
        <div className="cm-card__eln">
          <b>{label.name}</b>
          <span>{label.detail}</span>
        </div>
        {label.place ? <div className="cm-card__place">{label.place}</div> : null}
        {editing && editing.messageId === first?.id ? editor : <div className="cm-card__text">{showInvisibles(first?.text ?? "")}</div>}
        {note ? (
          <div className="cm-note">
            {thread.pictureId && p.pictureUrl ? (
              <CommentThumb pictureId={thread.pictureId} pictureUrl={p.pictureUrl} target={thread.target} />
            ) : null}
            <span>{note}</span>
          </div>
        ) : null}
      </div>
      <div className="cm-card__side" onClick={(e) => e.stopPropagation()}>
        <span className="cm-card__age">{word}</span>
        <span className="cm-card__ax">
          {draftOnly ? (
            <>
              <button type="button" className="cm-ib" aria-label="Edit" title="Edit" onClick={() => setEdit({ messageId: unsent.id, text: unsent.text })}>
                <Pencil size={13} />
              </button>
              <button type="button" className="cm-ib" aria-label="Delete" title="Delete" onClick={() => actions.deleteDraft(thread.id)}>
                <Trash2 size={13} />
              </button>
            </>
          ) : pin === "resolved" ? (
            <button type="button" className="cm-btn cm-btn--ghost" onClick={() => actions.reopen(thread.id)}>
              Reopen
            </button>
          ) : unsent ? (
            <span>{word}</span> // a thread with an unsent message can't be resolved
          ) : (
            <button type="button" className="cm-btn cm-btn--ghost" onClick={() => actions.resolve(thread.id)}>
              Resolve
            </button>
          )}
        </span>
      </div>
      <div className="cm-card__more">
        {rest.map((m) => {
          if (isUnsent(m)) {
            return (
              <div key={m.id} className="cm-reply cm-reply--draft">
                <div className="cm-reply__who">
                  {m.state === "sending" ? "Your reply, sending" : `Your reply, ${m.attachedTo ? "not sent" : "not attached"}`}
                  {m.state === "draft" ? (
                    <span className="cm-reply__ax" onClick={(e) => e.stopPropagation()}>
                      <button type="button" className="cm-ib" aria-label="Edit reply" title="Edit reply" onClick={() => setEdit({ messageId: m.id, text: m.text })}>
                        <Pencil size={13} />
                      </button>
                      <button type="button" className="cm-ib" aria-label="Delete reply" title="Delete reply" onClick={() => actions.deleteDraft(thread.id)}>
                        <Trash2 size={13} />
                      </button>
                    </span>
                  ) : null}
                </div>
                {editing?.messageId === m.id ? editor : <div className="cm-card__text">{showInvisibles(m.text)}</div>}
              </div>
            );
          }
          const agent = m.author === "user" ? undefined : p.agentOf?.(m.author);
          return m.text ? (
            <div key={m.id} className="cm-reply">
              <div className="cm-reply__who">
                {agent?.icon}
                {m.author === "user" ? "You" : (agent?.name ?? "Agent")}
                <span className="cm-reply__age">{age(m.sentAt ?? m.createdAt)}</span>
              </div>
              <div className="cm-card__text">{showInvisibles(m.text)}</div>
            </div>
          ) : null;
        })}
        {progress ? <TurnProgressLine progress={progress} /> : null}
        {pin === "resolved" ? <div className="cm-card__by">Resolved by {thread.resolvedBy === "user" ? "you" : "the agent"}</div> : null}
        {selected && !unsent && pin !== "resolved" ? (
          <div className="cm-rbox" onClick={(e) => e.stopPropagation()}>
            <textarea
              className="cm-ta cm-ta--one"
              rows={1}
              placeholder="Reply…"
              aria-label={`Reply to comment ${thread.number}`}
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                if (isSubmitKey(e)) void addReply();
              }}
            />
            {error}
            {reply ? (
              <button type="button" className="cm-btn" title="Goes out with your next send" onClick={() => void addReply()}>
                Add reply
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  );
}
