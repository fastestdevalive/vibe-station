import { Check, Loader2, PencilLine, Pencil, Trash2 } from "lucide-react";
import type { CommentThread } from "@/api/types";
import type { Unfinished } from "../data/unfinished";
import { CommentThumb } from "../surface/CommentThumb";
import { currentTarget, describeTarget } from "../surface/describe";
import { PinBadge } from "../surface/Pin";
import { age, anchorNote, threadStatus } from "../surface/status";
import type { AgentOf, PictureUrl } from "../surface/types";
import { showInvisibles } from "../visibleText";
import { RESTART_NOTE } from "../data/threadActions";
import { draftOf, rowState } from "./model";
import type { SendPhase } from "./useSendPhases";

export interface CommentListRowProps {
  thread: CommentThread;
  /** The row the list's one tab stop is on. */
  current: boolean;
  /** Ticked: goes with the next send. */
  ticked: boolean;
  /** `false`: single ticks aren't possible here (old daemon), so no checkbox. */
  showTick: boolean;
  canTick: boolean;
  /** Terminal ticks say "Not sent" either way. */
  terminal: boolean;
  offline: boolean;
  phase?: SendPhase;
  agentOf: AgentOf;
  pictureUrl: PictureUrl;
  onOpen(): void;
  onToggle(): void;
  onEdit(): void;
  onDelete(): void;
  onResolve(): void;
  onReopen(): void;
}

const PHASE = { waits: "Sending · waits its turn", scheduled: "Sending · scheduled" } as const;

/** One comment: the pin, where it is, two lines of text and one state line. Reading and replying happen at the spot. */
export function CommentListRow(p: CommentListRowProps) {
  const t = p.thread;
  const state = rowState(t);
  const target = currentTarget(t);
  const label = describeTarget(target, true);
  const quote = target.kind === "text" ? target.quote.split("\n", 1)[0] : "";
  const where = label.detail ?? (quote ? showInvisibles(quote) : label.place);
  const text = showInvisibles(t.messages[0]?.text ?? "");
  const note = anchorNote(t, false);
  const sending = state.kind === "sending";
  const draft = !sending && !t.resolvedAt ? t.messages.find((m) => m.state === "draft") : undefined;
  const tickable = !!draftOf(t) && state.kind === "draft" && p.showTick;
  const last = t.messages[t.messages.length - 1];
  const when = !draft && !sending && last ? age(last.sentAt ?? last.createdAt) : "";
  const agent = state.kind === "replied" ? p.agentOf(state.author) : state.kind === "sent" && state.sentTo ? p.agentOf(state.sentTo) : undefined;
  const tab = p.current ? 0 : -1;
  const unsentWords = p.ticked || p.terminal ? "Not sent" : "Not attached";

  return (
    <li
      className={`cmp-row${sending ? " cmp-row--sending" : ""}${t.resolvedAt ? " cmp-row--resolved" : ""}`}
      data-row-id={t.id}
      onClick={p.onOpen}
    >
      <PinBadge state={threadStatus(t).pin} number={t.number} />
      <div className="cmp-row__body">
        <button
          type="button"
          className="cmp-open"
          data-nav={t.id}
          tabIndex={tab}
          aria-label={`Comment ${t.number}, ${label.name}${where ? ` ${where}` : ""}: ${text}`}
          onClick={(e) => {
            e.stopPropagation();
            p.onOpen();
          }}
        >
          <span className="cmp-row__head">
            <b>{label.name}</b>
            <span className={`cmp-row__where${target.kind === "text" ? " cmp-row__where--code" : ""}`}>{where}</span>
            {when ? <span className="cmp-row__age">{when}</span> : null}
          </span>
          <span className="cmp-row__text">{text}</span>
        </button>
        {note ? <div className="cmp-line cmp-line--note">{note}</div> : null}
        {state.kind === "sending" ? (
          <div className="cmp-line">
            <Loader2 size={12} aria-hidden="true" className="cmp-spin" />
            <span>{p.phase ? PHASE[p.phase] : "Sending"}</span>
          </div>
        ) : state.kind === "resolved" ? (
          <div className="cmp-line">
            <span>Resolved by {state.by}</span>
          </div>
        ) : state.kind === "draft" ? (
          <>
            {state.reply != null ? (
              <div className="cmp-line">
                <span>Your reply: {showInvisibles(state.reply)}</span>
              </div>
            ) : null}
            {tickable ? (
              <button
                type="button"
                className="cmp-tick"
                role="checkbox"
                aria-checked={p.ticked}
                aria-label={`Send comment ${t.number}`}
                title={p.ticked ? "Goes out with the next send. Press to leave it out." : "Press to send it with the others."}
                tabIndex={-1}
                disabled={p.offline || !p.canTick}
                onClick={(e) => {
                  e.stopPropagation();
                  p.onToggle();
                }}
              >
                <i aria-hidden="true">{p.ticked ? <Check size={10} strokeWidth={3.4} /> : null}</i>
                {unsentWords}
              </button>
            ) : (
              <div className="cmp-line" title={p.showTick ? undefined : RESTART_NOTE}>
                <span>{unsentWords}</span>
              </div>
            )}
          </>
        ) : state.kind === "replied" ? (
          <div className="cmp-line" title={showInvisibles(state.text)}>
            {agent?.icon}
            <span>{showInvisibles(state.text)}</span>
          </div>
        ) : (
          <div className="cmp-line">
            <span>Sent to {agent?.name ?? "the agent"}</span>
          </div>
        )}
      </div>
      {t.target.kind === "page" || t.target.kind === "video" || t.target.kind === "device" ? (
        <CommentThumb pictureId={t.pictureId} pictureUrl={p.pictureUrl} target={t.target} />
      ) : null}
      {sending ? null : (
        <span className="cmp-acts" onClick={(e) => e.stopPropagation()}>
          {draft ? (
            <>
              {t.target.kind !== "unknown" ? (
                <button type="button" className="cm-ib" aria-label="Edit" title="Edit" tabIndex={tab} disabled={p.offline} onClick={p.onEdit}>
                  <Pencil size={13} />
                </button>
              ) : null}
              <button type="button" className="cm-ib" aria-label="Delete" title="Delete" tabIndex={tab} disabled={p.offline} onClick={p.onDelete}>
                <Trash2 size={13} />
              </button>
            </>
          ) : (
            <button type="button" className="cm-btn cm-btn--ghost" tabIndex={tab} disabled={p.offline} onClick={t.resolvedAt ? p.onReopen : p.onResolve}>
              {t.resolvedAt ? "Reopen" : "Resolve"}
            </button>
          )}
        </span>
      )}
    </li>
  );
}

export function UnfinishedRow(p: { item: Unfinished; current: boolean; onOpen(): void; onDelete(): void }) {
  const u = p.item;
  const label = describeTarget(u.target, true);
  const where = label.place ?? u.key.slice(u.key.lastIndexOf("/") + 1);
  const tab = p.current ? 0 : -1;
  return (
    <li className="cmp-row cmp-row--unfinished" data-row-id={u.id} onClick={p.onOpen}>
      <PinBadge state="unfinished" />
      <div className="cmp-row__body">
        <button
          type="button"
          className="cmp-open"
          data-nav={u.id}
          tabIndex={tab}
          aria-label={`Unfinished comment on ${where}. Continue writing.`}
          onClick={(e) => {
            e.stopPropagation();
            p.onOpen();
          }}
        >
          <span className="cmp-row__head">
            <PencilLine size={12} aria-hidden="true" />
            <b>{label.name}</b>
            <span className="cmp-row__where">{where}</span>
          </span>
          <span className="cmp-row__text">{showInvisibles(u.text)}</span>
        </button>
      </div>
      <span className="cmp-acts cmp-acts--always" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="cm-ib" aria-label="Delete unfinished comment" title="Delete" tabIndex={tab} onClick={p.onDelete}>
          <Trash2 size={13} />
        </button>
      </span>
    </li>
  );
}
