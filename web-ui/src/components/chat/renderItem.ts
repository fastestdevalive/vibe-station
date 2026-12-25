import type { Attachment, CarryOver, PermissionOutcomeLine, ReviewRecord, RevertCard, SentComments } from "@/api/types";
import type { ToolCallEntry } from "./toolFormat";

/** One rendered transcript row (what `groupEvents` / `mergeToolRuns` produce). Lives here, not in MessageList, so lib/ can use it without importing a component. */
export type RenderItem =
  | {
      type: "user";
      id: string;
      text: string;
      attachments?: Attachment[];
      turnId?: string;
      /** The event's seq, set on a persisted turn (absent on a row not in the log yet). */
      seq?: number;
      cancelled?: boolean;
      /** Set on a message steered into a running turn (that turn's id). */
      steeredInto?: string;
      ts?: string;
      /** The turn's review comments (stored snapshot, or parsed from imported history). Never on cancelled rows. */
      review?: ReviewRecord;
      reviewParsed?: boolean;
      comments?: SentComments;
    }
  | { type: "assistant"; id: string; text: string; turnId?: string; ts?: string }
  | {
      type: "thinking";
      id: string;
      text: string;
      turnId?: string;
      startedTs: string;
      endedTs?: string;
      /** True when at least one tool call happened while this group was open —
       *  the completed label then reads "Worked for Xs" instead of "Thought
       *  for Xs", since the span covered real work, not just reasoning. */
      hadToolCall?: boolean;
      /** Whether this group is still empty AT THE POSITION IT OCCUPIES —
       *  set at push time, and cleared only by an append that lands while the
       *  group is still the trailing item (so its position is honest).
       *  `mergeToolRuns` drops such groups between tool calls, so an empty blip
       *  never fragments one logical tool run. Testing the item's current text
       *  at merge time instead would let text appended after an intervening
       *  tool call resurrect the group at its stale, too-early position. */
      openedEmpty: boolean;
    }
  | ({ type: "tool" } & ToolCallEntry)
  | { type: "toolRun"; id: string; tools: ToolCallEntry[] }
  | { type: "revert"; id: string; card: RevertCard; ts?: string }
  | { type: "error"; id: string; text: string; ts?: string }
  | { type: "status"; id: string; text: string; permission?: PermissionOutcomeLine; ts?: string }
  | { type: "system_event"; id: string; text: string; agentName?: string; ts?: string }
  | {
      type: "session_break";
      id: string;
      kind: "reset" | "switch";
      carryOver?: CarryOver;
      fromMode?: string;
      toMode?: string;
      fromProvider?: string;
      toProvider?: string;
      fromAccount?: string;
      toAccount?: string;
      text?: string;
      ts?: string;
    };
