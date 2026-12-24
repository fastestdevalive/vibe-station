import { useEffect, useRef, useState } from "react";
import { Clock, ListEnd } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Attachment, Command } from "@/api/types";
import type { EditingDraft } from "@/hooks/useChat";
import { plural } from "@/lib/plural";
import { renderDraftText } from "@/lib/mentions";
import { MessageSquare } from "lucide-react";
import { QueuedTurnEditor } from "./QueuedTurnEditor";
import { DockRow } from "./dock/DockRow";
import { useChatDock } from "./dock/dockContext";

export type QueuedTrayStatus = "queued" | "editing" | "pending";

export interface QueuedTrayRow {
  turnId: string;
  text: string;
  attachments?: Attachment[];
  status: QueuedTrayStatus;
  /** This turn was originally a scheduled send that fired while the agent was
   *  busy, so it landed in the queue — shown with a subtle clock marker. */
  scheduled?: boolean;
  /** Present when THIS tab is editing the row (prefill for the inline editor). */
  draft?: EditingDraft;
  /** Number of comments the turn carries (summary line, and the editor's Keep / Detach chip). */
  commentCount?: number;
}

/** Notice slot info (subagent-ux-v2) — displayed as a muted row above human queue rows. */
export interface NoticeSlotInfo {
  children: Record<string, string>;
  running: boolean;
}

export interface QueuedTrayProps {
  api: ApiInstance;
  sessionId: string;
  /** Oldest first (top); the newest sits nearest the composer (bottom). */
  rows: QueuedTrayRow[];
  onEdit: (turnId: string) => void;
  onSendNow: (turnId: string) => void;
  onCancel: (turnId: string) => void;
  onSave: (turnId: string, message: string, attachmentIds: string[], keepComments?: boolean) => Promise<void>;
  onDiscard: (turnId: string) => void;
  /** Salvage edited content into the composer when a Save fails (A9). */
  onSalvage: (message: string, attachments: Attachment[]) => void;
  /** Return focus to the composer (Escape from a row). */
  focusComposer?: () => void;
  /** Session's slash-command/skill catalog, threaded into `QueuedTurnEditor`. */
  commands?: Command[];
  /** Pending notice slot (subagent-ux-v2) — muted row rendered above human queue rows. */
  noticeSlot?: NoticeSlotInfo;
  /** Called when the user clicks Dismiss on the notice slot row. */
  onDismissNotice?: () => void;
  /** Called when the user clicks Send now on the notice slot row. */
  onSendNoticeNow?: () => void;
}

/**
 * Queued-turn tray, mounted directly above the composer. Messages sent while a
 * turn is running stack here (oldest on top) instead of appearing in the chat
 * log — each row can be edited, promoted ("send now"), or cancelled while it
 * waits. Up/Down arrow keys move focus between rows (roving tabindex); Escape
 * returns focus to the composer. When a turn starts running it leaves the queue
 * (meta drops its turnId) and its message re-appears in the conversation.
 */
export function QueuedTray({
  api,
  sessionId,
  rows,
  onEdit,
  onSendNow,
  onCancel,
  onSave,
  onDiscard,
  onSalvage,
  focusComposer,
  commands,
  noticeSlot,
  onDismissNotice,
  onSendNoticeNow,
}: QueuedTrayProps) {
  const [focusedIndex, setFocusedIndex] = useState(0);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);

  // Keep the focused index in range as rows come and go (turn started/cancelled).
  // Never steal focus on row changes — only explicit arrow presses move focus.
  useEffect(() => {
    if (focusedIndex > rows.length - 1) setFocusedIndex(Math.max(0, rows.length - 1));
  }, [rows.length, focusedIndex]);

  // An inline editor lives in the open list — never leave it hidden behind a
  // closed row. (Without a ChatDock provider the row owns its state; nothing to do.)
  const dock = useChatDock();
  const hasEditing = rows.some((r) => r.status === "editing" && r.draft);
  useEffect(() => {
    if (hasEditing && dock && dock.openId !== "queued") dock.setOpenId("queued");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasEditing]);

  if (rows.length === 0 && !noticeSlot) return null;

  const queuedCount = rows.length + (noticeSlot && !noticeSlot.running ? 1 : 0);
  const nextText = rows[0] ? renderDraftText(rows[0].text) : "";
  const preview = nextText.length > 48 ? `${nextText.slice(0, 47)}…` : nextText;

  function moveFocus(delta: number) {
    const next = Math.min(Math.max(focusedIndex + delta, 0), rows.length - 1);
    setFocusedIndex(next);
    rowRefs.current[next]?.focus();
  }

  return (
    <DockRow
      id="queued"
      className="chat-queued-tray"
      icon={<ListEnd size={14} aria-hidden="true" />}
      title="Queued"
      label={preview}
      count={`${queuedCount}`}
      ariaLabel={`Queued messages, ${queuedCount} queued`}
    >
    <div
      className="chat-queued-tray__list"
      role="list"
      aria-label="Queued messages"
      onKeyDown={(e) => {
        // The inline editor's textarea owns its own arrows/Escape — never hijack.
        if ((e.target as HTMLElement).closest("textarea, input")) return;
        if (e.key === "ArrowDown") {
          e.preventDefault();
          moveFocus(1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          moveFocus(-1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          focusComposer?.();
        }
      }}
    >
      {noticeSlot && !noticeSlot.running ? (() => {
        const names = Object.values(noticeSlot.children);
        const subagentSuffix = names.length <= 1
          ? "subagent has update, will wake parent when idle"
          : "subagents have update, will wake parent when idle";
        const ariaLabel = names.length === 0
          ? "Subagent has update, will wake parent when idle"
          : `${names.join(", ")} ${subagentSuffix}`;
        return (
          <div
            key="__notice__"
            className="chat-queued-tray__row chat-queued-tray__row--notice"
            role="listitem"
            aria-label={ariaLabel}
          >
            <div className="chat-queued-tray__text chat-queued-tray__text--notice">
              {names.map((name, idx) => (
                <span key={`${name}-${idx}`} className="chat-queued-tray__chip" data-testid="notice-child-chip">
                  {name}
                </span>
              ))}
              <span className="chat-queued-tray__notice-label">{subagentSuffix}</span>
            </div>
            <div className="chat-queued-tray__actions">
              <button
                type="button"
                className="chat-queued-tray__action"
                aria-label="Send now"
                title="Send now (interrupts the current turn)"
                onClick={() => onSendNoticeNow?.()}
              >
                ⏭
              </button>
              <button
                type="button"
                className="chat-queued-tray__action"
                aria-label="Dismiss wake-up"
                title="Cancel / Dismiss"
                onClick={() => onDismissNotice?.()}
              >
                ✕
              </button>
            </div>
          </div>
        );
      })() : null}
      {rows.map((row, i) => {
        const editing = row.status === "editing";
        const localEdit = editing && row.draft;
        // `row.text` is the RAW wire string (Decision 2) — a queued turn that
        // carries chips holds `{/name args}` tokens and `\{`-escaped braces.
        // Never render it directly (Phase 7 Risk 5, escape leakage): the tray
        // shows the same `/name args` form the transcript bubble does.
        const displayText = renderDraftText(row.text);
        return (
          <div
            key={row.turnId}
            ref={(el) => {
              rowRefs.current[i] = el;
            }}
            className={`chat-queued-tray__row chat-queued-tray__row--${row.status}`}
            role="listitem"
            tabIndex={i === focusedIndex ? 0 : -1}
            aria-label={`Queued message: ${displayText || (row.commentCount ? plural(row.commentCount, "comment", "comments") : "(attachments only)")}`}
          >
            {localEdit ? (
              <QueuedTurnEditor
                api={api}
                sessionId={sessionId}
                turnId={row.turnId}
                initialText={row.draft!.message}
                initialAttachments={row.draft!.attachments}
                commands={commands}
                {...(row.commentCount ? { commentCount: row.commentCount } : {})}
                onSave={async (message, attachments, keepComments) => {
                  try {
                    if (keepComments === false) await onSave(row.turnId, message, attachments.map((a) => a.id), false);
                    else await onSave(row.turnId, message, attachments.map((a) => a.id));
                  } catch {
                    // Save lost the race (turn started / another tab won) — salvage
                    // the edited content into the composer so no input is dropped (A9).
                    onSalvage(message, attachments);
                  }
                }}
                onDiscard={() => onDiscard(row.turnId)}
              />
            ) : (
              <>
                {row.scheduled ? (
                  <span
                    className="chat-queued-tray__schedule-icon chat-queued-tray__schedule-icon--fired"
                    title="Scheduled message — it was due while the agent was busy, so it's queued"
                    aria-label="Scheduled earlier"
                  >
                    <Clock size={12} />
                  </span>
                ) : null}
                <div className="chat-queued-tray__text" title={displayText}>
                  {displayText ? displayText : row.commentCount ? null : "(attachments only)"}
                  {row.commentCount ? (
                    <div className="comment-queued-line" data-testid="queued-comments-line">
                      <MessageSquare size={13} aria-hidden />
                      <span>{plural(row.commentCount, "comment", "comments")}</span>
                      {!editing ? <span className="comment-queued-line__muted">· queued</span> : null}
                    </div>
                  ) : null}
                </div>
                {!editing ? <span className="chat-queued-tray__label">Queued</span> : null}
                {editing ? (
                  <div className="chat-queued-tray__badge">editing…</div>
                ) : (
                  <div className="chat-queued-tray__actions">
                    <button
                      type="button"
                      className="chat-queued-tray__action"
                      aria-label="Send now"
                      title="Send now (interrupts the current turn)"
                      onClick={() => onSendNow(row.turnId)}
                      disabled={row.status === "pending"}
                    >
                      ⏭
                    </button>
                    <button
                      type="button"
                      className="chat-queued-tray__action"
                      aria-label="Edit queued message"
                      title="Edit"
                      onClick={() => onEdit(row.turnId)}
                      disabled={row.status === "pending"}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="chat-queued-tray__action"
                      aria-label="Cancel queued turn"
                      title="Cancel"
                      onClick={() => onCancel(row.turnId)}
                    >
                      ✕
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
    </DockRow>
  );
}
