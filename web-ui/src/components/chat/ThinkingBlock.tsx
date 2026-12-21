import { memo } from "react";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { useStreamRevealFresh } from "./motion/useStreamReveal";
import { useRowOpen } from "./rowUiState";
import { useFindMarks, FindMarksContext } from "./find/FindMarksContext";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";

interface ThinkingBlockProps {
  text: string;
  /** Collapsed by default; expands on click. */
  defaultOpen?: boolean;
  /** Stable key for this row within the `MessageList` — used to persist the
   *  block's open/closed state across virtualized unmount/remount. */
  rowKey?: string;
  /** Find-mark key prefix: the row's `MessageNav` anchor (`th:`), so the ordinal
   *  walk resolves marks inside that anchor only. */
  findKeyPrefix?: string;
  /** `ts` of the first event in this thinking group (always present —
   *  `groupEvents` stamps it when the group opens). */
  startedTs: string;
  /** `ts` of the event that closed this group (a `text` reply, a turn-end
   *  meta event, or the first event of the next turn); unset while the
   *  block is still live. */
  endedTs?: string;
  /** True when a tool call ran while this thinking group was open — the
   *  completed label reads "Worked for Xs" instead of "Thought for Xs". */
  hadToolCall?: boolean;
  /** Optional repo-image resolution context, forwarded to markdown. */
  api?: ApiInstance | null;
  worktreeId?: string | null;
  scope?: FileScope;
  /** The live tail of an active turn: while open, its text is revealed at a steady pace, like the reply (M11). */
  live?: boolean;
  sessionId?: string;
  cwd?: string;
}

/** "Thought for Xs" once `endedTs` is set, else the live "Thinking" label —
 *  the only place elapsed time renders (Decision 4). Rounds to the nearest
 *  second; a sub-second span still reads "Thought for 0s" rather than being
 *  suppressed, so a very quick thinking burst doesn't look unresolved.
 *
 *  No trailing "…" on the live label, matching `turnLabel`'s busy strings —
 *  the "in progress" continuation is carried by the trailing
 *  `WorkingIndicator`'s animated dots. In practice `MessageList` no longer
 *  renders a still-open thinking group at all, so the live label only
 *  surfaces via the malformed-timestamp fallback below. */
function thinkingLabel(startedTs: string, endedTs: string | undefined, hadToolCall = false): string {
  // The LIVE label stays "Thinking" either way — only the completed label
  // distinguishes a reasoning-only span from one that spanned real work.
  if (!endedTs) return "Thinking";
  const seconds = Math.round((Date.parse(endedTs) - Date.parse(startedTs)) / 1000);
  // Either timestamp can be empty/malformed (e.g. test fixtures, or a
  // historical event predating this field) — `Date.parse` on an empty string
  // is NaN, which would otherwise render "Thought for NaNs". Fall back to the
  // live label rather than showing a broken duration.
  if (!Number.isFinite(seconds)) return "Thinking";
  return hadToolCall ? `Worked for ${seconds}s` : `Thought for ${seconds}s`;
}

/** Collapsible dim "Thinking" / "Thought for Xs" reasoning block (Decision 9,
 *  extended by Decision 4). Signature-only / redacted thinking events carry no
 *  text — those render as a plain label with no chevron, since there's
 *  nothing to expand. */
export const ThinkingBlock = memo(function ThinkingBlock({ text, defaultOpen = false, rowKey, findKeyPrefix, startedTs, endedTs, hadToolCall, api, worktreeId, scope, live = false, sessionId, cwd }: ThinkingBlockProps) {
  const [open, setOpen] = useRowOpen(rowKey != null ? `think:${rowKey}` : undefined, defaultOpen);
  // Paced only while it is open, still thinking and the live tail; opening it mid-stream shows what is there at once.
  const streaming = live && open && !endedTs;
  const { text: shownText, fresh } = useStreamRevealFresh(text, streaming, rowKey != null ? `th:${rowKey}` : undefined);
  const findMarks = useFindMarks();
  const findMarksForThinking = findMarks?.scope === "all" ? findMarks : null;
  const hasContent = text.trim().length > 0;
  const label = thinkingLabel(startedTs, endedTs, hadToolCall);
  if (!hasContent) {
    return (
      <div className="chat-thinking">
        <span className="chat-thinking__toggle chat-thinking__toggle--static">
          <span className="chat-thinking__label">{label}</span>
        </span>
      </div>
    );
  }
  return (
    <div className="chat-thinking">
      <button
        type="button"
        className="chat-thinking__toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="chat-thinking__caret" aria-hidden>{open ? "▾" : "▸"}</span>
        <span className="chat-thinking__label">{label}</span>
      </button>
      {/* No second footer-row copy of `label` below the body: the toggle row
       *  above already reads "Thought for Xs" once ended, and repeating the
       *  identical string ~3 lines apart inside one card is exactly the
       *  redundancy this pass removed elsewhere (the StatusBar busy label).
       *  Plan Decision 4 offered the footer row OR the toggle-label swap as
       *  alternatives — the toggle-label swap is implemented, so the footer
       *  row is redundant, not additive. */}
      {open ? (
        <div className="chat-thinking__body">
          <FindMarksContext.Provider value={findMarksForThinking}>
            <StreamingMarkdown source={shownText} api={api} worktreeId={worktreeId} scope={scope} rowKey={rowKey} findKeyPrefix={findKeyPrefix} streaming={streaming} fresh={fresh} sessionId={sessionId} cwd={cwd} />
          </FindMarksContext.Provider>
        </div>
      ) : null}
    </div>
  );
});
