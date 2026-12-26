import { MessageSquare } from "lucide-react";
import type { CommentThread } from "@/api/types";
import { showInvisibles } from "../visibleText";
import { CommentThumb } from "./CommentThumb";
import { composerBatch, countWords } from "./composerBatch";
import { currentTarget, describeTarget } from "./describe";
import { PinBadge } from "./Pin";
import { threadStatus, type PinState } from "./status";
import type { DescribeTarget, PictureUrl, TargetLabel } from "./types";
import "./rows.css";

/** One row of the composer tray and the sent card: picture, pin, place and text. */
export function CommentRow(p: {
  number: number;
  state: PinState;
  label: TargetLabel;
  text: string;
  thumb: React.ReactNode;
  onOpen?(): void;
}) {
  return (
    <button type="button" className="cm-row" onClick={p.onOpen} disabled={!p.onOpen}>
      {p.thumb}
      <PinBadge state={p.state} number={p.number} />
      <span className="cm-row__t">
        <span className="cm-row__l1">
          <b>{p.label.name}</b> {p.label.detail}
          <span className="cm-row__src">{p.label.place}</span>
        </span>
        <span className="cm-row__l2">{showInvisibles(p.text)}</span>
      </span>
    </button>
  );
}

export interface CommentRowsProps {
  /** Every thread of the scope. */
  threads: readonly CommentThread[];
  /** This composer's agent. */
  sessionId: string;
  onOpen(threadId: string): void;
  onAttach(): void;
  onDetach(): void;
  /** Open comments of the scope, sent or not: "Show all N" toggles the comment list. */
  openCount: number;
  onShowAll(): void;
  describe?: DescribeTarget;
  pictureUrl?: PictureUrl;
}

/** The comments above a composer. Renders nothing when there is nothing to attach or detach. */
export function CommentRows(p: CommentRowsProps) {
  const { attached, loose } = composerBatch(p.threads, p.sessionId);
  const showAll = (
    <button type="button" className="cm-btn cm-btn--link" title="Every comment here, sent or not" onClick={p.onShowAll}>
      Show all {p.openCount}
    </button>
  );
  if (!attached.length) {
    return loose.length ? (
      <div className="cm-tray cm-tray--detached">
        <button type="button" className="cm-btn cm-btn--ghost" title="Send them with your next message" onClick={p.onAttach}>
          <MessageSquare size={13} aria-hidden="true" />
          {countWords(loose)} · Attach
        </button>
        {showAll}
      </div>
    ) : null;
  }
  return (
    <div className="cm-tray">
      <div className="cm-tray__hd">
        <MessageSquare size={12} aria-hidden="true" />
        <span className="cm-tray__count">{countWords(attached)} attached</span>
        {showAll}
        <button type="button" className="cm-btn cm-btn--link" onClick={p.onDetach}>
          Detach
        </button>
      </div>
      <div className="cm-tray__rows">
        {attached.map(({ thread, draft }) => (
          <CommentRow
            key={thread.id}
            number={thread.number}
            state={threadStatus(thread).pin}
            label={(p.describe ?? describeTarget)(currentTarget(thread))}
            text={thread.messages.length > 1 ? `Reply: ${draft.text}` : draft.text}
            thumb={<CommentThumb pictureId={thread.pictureId} pictureUrl={p.pictureUrl} target={thread.target} />}
            onOpen={() => p.onOpen(thread.id)}
          />
        ))}
      </div>
    </div>
  );
}
