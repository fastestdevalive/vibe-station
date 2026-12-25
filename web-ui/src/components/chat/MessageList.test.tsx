import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { __resetSendForTests, armSend, hasArmedSend } from "./motion/sendRise";
import type { NormalizedEvent } from "@/api/types";
import { createMockApi } from "@/api/mock";
import { MessageList, groupEvents, mergeToolRuns } from "./MessageList";
import { useWorkspaceStore } from "@/hooks/useStore";
import { setLinkNavigator } from "@/lib/links/linkNavigator";
import type { ApiInstance } from "@/api";

function userEvent(turnId: string, text: string, edited = false): NormalizedEvent {
  return {
    id: `${turnId}-${edited ? "edit" : "orig"}`,
    sessionId: "s1",
    ts: new Date().toISOString(),
    provider: "claude",
    kind: "user",
    role: "user",
    text,
    turnId,
    ...(edited ? { edited: true } : {}),
  };
}

describe("groupEvents imported review blocks (L6-13)", () => {
  it("an unchanged user event yields the same review object across calls", () => {
    const ev = userEvent("t9", 'hi\n\nReview comments (1) · main\n\n1) File: a.rs\n   Quote: "x"\n   Comment: y');
    const a = groupEvents([ev]).find((i) => i.type === "user") as { review?: unknown };
    const b = groupEvents([ev]).find((i) => i.type === "user") as { review?: unknown };
    expect(a.review).toBeDefined();
    expect(b.review).toBe(a.review);
  });
});

describe("groupEvents dedupe (2.T1 / A7)", () => {
  it("keeps ONE bubble per turnId at the first position with the latest text", () => {
    const items = groupEvents([
      userEvent("t1", "original"),
      {
        id: "asst",
        sessionId: "s1",
        ts: "",
        provider: "claude",
        kind: "text",
        text: "…",
        turnId: "t1",
      },
      userEvent("t1", "edited text", true),
    ]);
    const users = items.filter((i) => i.type === "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ type: "user", text: "edited text", turnId: "t1" });
    // First position preserved: the user bubble is item 0, assistant after it.
    expect(items[0]!.type).toBe("user");
  });
});

describe("groupEvents mention hydration is by id", () => {
  it("two same-named agents in one message rehydrate to their own chips", () => {
    const ev: NormalizedEvent = {
      ...userEvent("t1", "@agent:main (id=s-b) then @agent:main (id=s-a)"),
      mentions: [
        { kind: "agent", id: "s-a", label: "main" },
        { kind: "agent", id: "s-b", label: "main" },
      ],
    };
    const [item] = groupEvents([ev]).filter((i) => i.type === "user");
    expect(item).toMatchObject({
      type: "user",
      text: '{@agent ["s-b","main"]} then {@agent ["s-a","main"]}',
    });
  });
});

function statusEvent(id: string, text: string): NormalizedEvent {
  return { id, sessionId: "s1", ts: "", provider: "claude", kind: "status", text };
}

function textEvent(id: string, turnId: string, text: string): NormalizedEvent {
  return { id, sessionId: "s1", ts: "", provider: "claude", kind: "text", role: "assistant", text, turnId };
}

function thinkingEvent(id: string, turnId: string, text: string, ts = ""): NormalizedEvent {
  return { id, sessionId: "s1", ts, provider: "claude", kind: "thinking", text, turnId };
}

function toolUseEvent(id: string, turnId: string, ts = "", toolName = "Bash"): NormalizedEvent {
  return { id, sessionId: "s1", ts, provider: "claude", kind: "tool_use", toolName, toolId: id, turnId };
}

function toolResultEvent(
  id: string,
  toolId: string,
  turnId: string,
  status: "completed" | "failed" | "in_progress" | "pending" = "completed",
  ts = "",
): NormalizedEvent {
  return { id, sessionId: "s1", ts, provider: "claude", kind: "tool_result", toolId, toolStatus: status, turnId };
}

describe("groupEvents assistant turn boundaries", () => {
  it("merges streaming deltas within a turn but splits consecutive turns", () => {
    const items = groupEvents([
      textEvent("a1", "t1", "Hello "),
      textEvent("a2", "t1", "world"),
      textEvent("b1", "t2", "Second reply"),
      textEvent("c1", "t3", "Third reply"),
    ]);
    const assistants = items.filter((i) => i.type === "assistant") as { text: string }[];
    expect(assistants.map((a) => a.text)).toEqual(["Hello world", "Second reply", "Third reply"]);
  });
});

describe("groupEvents task_signal (6.T3)", () => {
  it("renders no item and does not close an open thinking group", () => {
    const signal: NormalizedEvent = {
      id: "sig1",
      sessionId: "s1",
      ts: "",
      provider: "claude",
      kind: "task_signal",
      turnId: "t1",
      taskSignal: { subtype: "task_started", task_id: "b1" },
    };
    expect(groupEvents([signal])).toEqual([]);
    const withSignal = groupEvents([
      thinkingEvent("th1", "t1", "a"),
      signal,
      thinkingEvent("th2", "t1", "b"),
    ]);
    const without = groupEvents([thinkingEvent("th1", "t1", "a"), thinkingEvent("th2", "t1", "b")]);
    expect(withSignal.map((i) => i.type)).toEqual(without.map((i) => i.type));
  });
});

describe("groupEvents plan rows", () => {
  it("renders no item (not even a status line) and does not close an open thinking group", () => {
    const plan: NormalizedEvent = {
      id: "plan1",
      sessionId: "s1",
      ts: "",
      provider: "claude",
      kind: "plan",
      turnId: "t1",
      text: "Plan updated \u00b7 1 of 2",
      planEntries: [
        { content: "Write it", status: "completed" },
        { content: "Test it", status: "in_progress" },
      ],
    };
    expect(groupEvents([plan])).toEqual([]);
    const withPlan = groupEvents([thinkingEvent("th1", "t1", "a"), plan, thinkingEvent("th2", "t1", "b")]);
    const without = groupEvents([thinkingEvent("th1", "t1", "a"), thinkingEvent("th2", "t1", "b")]);
    expect(withPlan.map((i) => i.type)).toEqual(without.map((i) => i.type));
    expect(withPlan.some((i) => i.type === "status")).toBe(false);
  });
});

describe("groupEvents status filtering (RA6 — benign rate-limit noise)", () => {
  it("drops benign 'rate limit: unknown'/'allowed' but keeps real throttles + other notes", () => {
    const items = groupEvents([
      statusEvent("s1", "rate limit: unknown"),
      statusEvent("s2", "rate limit: allowed"),
      statusEvent("s3", "rate limit: rejected"),
      statusEvent("s4", "Turn stopped"),
    ]);
    const texts = items.filter((i) => i.type === "status").map((i) => (i as { text: string }).text);
    expect(texts).toEqual(["rate limit: rejected", "Turn stopped"]);
  });
});

describe("groupEvents thinking merge/close (1.T1 / 1.T2)", () => {
  it("1.T1 — merges thinking across an intervening tool_use (same turnId, non-empty text) into one item", () => {
    const items = groupEvents([
      thinkingEvent("th1", "t1", "reasoning part one", "2024-01-01T00:00:00.000Z"),
      toolUseEvent("tool1", "t1", "2024-01-01T00:00:01.000Z"),
      thinkingEvent("th2", "t1", " and part two", "2024-01-01T00:00:02.000Z"),
    ]);
    const thinkingItems = items.filter((i) => i.type === "thinking");
    expect(thinkingItems).toHaveLength(1);
    expect(thinkingItems[0]).toMatchObject({ text: "reasoning part one and part two", startedTs: "2024-01-01T00:00:00.000Z" });
    expect((thinkingItems[0] as { endedTs?: string }).endedTs).toBeUndefined();
  });

  it("1.T1 — a tool_use from a DIFFERENT turnId does not merge into the still-open group, and closes it", () => {
    const items = groupEvents([
      thinkingEvent("th1", "t1", "turn one reasoning", "2024-01-01T00:00:00.000Z"),
      toolUseEvent("tool1", "t2", "2024-01-01T00:00:05.000Z"),
      thinkingEvent("th2", "t2", "turn two reasoning", "2024-01-01T00:00:06.000Z"),
    ]);
    const thinkingItems = items.filter((i) => i.type === "thinking") as { text: string; turnId?: string; endedTs?: string }[];
    expect(thinkingItems).toHaveLength(2);
    expect(thinkingItems[0]).toMatchObject({ text: "turn one reasoning", turnId: "t1", endedTs: "2024-01-01T00:00:05.000Z" });
    expect(thinkingItems[1]).toMatchObject({ text: "turn two reasoning", turnId: "t2" });
    expect(thinkingItems[1]!.endedTs).toBeUndefined();
  });

  it("1.T2 — a text event after thinking sets endedTs from that event's ts (not a synthetic 'now')", () => {
    // textEvent() stamps ts: "" — a raw event is used here to control the timestamp precisely.
    const items = groupEvents([
      thinkingEvent("th1", "t1", "reasoning", "2024-01-01T00:00:00.000Z"),
      { id: "a1", sessionId: "s1", ts: "2024-01-01T00:00:06.400Z", provider: "claude", kind: "text", text: "answer", turnId: "t1" },
    ]);
    expect((items.find((i) => i.type === "thinking") as { endedTs?: string }).endedTs).toBe("2024-01-01T00:00:06.400Z");
    expect(items.filter((i) => i.type === "assistant")).toHaveLength(1);
  });

  it("1.T2 — a second thinking burst after that text (same turnId) starts a NEW item", () => {
    const items = groupEvents([
      thinkingEvent("th1", "t1", "first burst", "2024-01-01T00:00:00.000Z"),
      textEvent("a1", "t1", "partial answer"),
      thinkingEvent("th2", "t1", "second burst", "2024-01-01T00:00:10.000Z"),
    ]);
    const thinkingItems = items.filter((i) => i.type === "thinking") as { text: string }[];
    expect(thinkingItems).toHaveLength(2);
    expect(thinkingItems.map((i) => i.text)).toEqual(["first burst", "second burst"]);
  });

  it("1.T3 — regression: empty/signature-only thinking events between tool calls still let mergeToolRuns collapse them into ONE toolRun", () => {
    const items = mergeToolRuns(
      groupEvents([
        toolUseEvent("a", "t1"),
        thinkingEvent("th1", "t1", ""),
        toolUseEvent("b", "t1"),
        thinkingEvent("th2", "t1", ""),
        toolUseEvent("c", "t1"),
      ]),
    );
    expect(items.map((i) => i.type)).toEqual(["toolRun"]);
    expect((items[0] as { tools: unknown[] }).tools).toHaveLength(3);
    expect(items.some((i) => i.type === "thinking")).toBe(false);
  });

  it("a group that opened EMPTY but later gained text is not swept under its stale position — the tool run stays whole", () => {
    // The late text arrives AFTER tool b, so it must not render between a and
    // b. The drop-rule keys on emptiness at creation, so the (still logically
    // empty at that point) group stays transparent to the run, and the merged
    // group renders after it.
    const items = mergeToolRuns(
      groupEvents([
        toolUseEvent("a", "t1"),
        thinkingEvent("th1", "t1", ""),
        toolUseEvent("b", "t1"),
        thinkingEvent("th2", "t1", "late reasoning"),
      ]),
    );
    expect(items.map((i) => i.type)).toEqual(["toolRun", "thinking"]);
    expect((items[0] as { tools: unknown[] }).tools).toHaveLength(2);
    expect((items[1] as { text: string }).text).toBe("late reasoning");
  });

  it("an empty/signature-only thinking event NOT sandwiched between tool calls survives and renders 'Thought for Xs'", () => {
    // The common real-world shape: Claude emits signature-only reasoning (text
    // "") and then answers. This used to be dropped in `groupEvents`, so no
    // ThinkingBlock ever rendered for it.
    const closed: NormalizedEvent[] = [
      thinkingEvent("th1", "t1", "", "2024-01-01T00:00:00.000Z"),
      { ...textEvent("a1", "t1", "answer"), ts: "2024-01-01T00:00:04.000Z" },
    ];
    const items = mergeToolRuns(groupEvents(closed));
    expect(items.filter((i) => i.type === "thinking")).toHaveLength(1);

    const { container } = render(<MessageList events={closed} pending={[]} />);
    const block = container.querySelector(".chat-thinking");
    expect(block).toBeTruthy();
    expect(block!.textContent).toContain("Thought for 4s");
  });

  it("hadToolCall: true when a tool call ran while the group was open, false for a thinking-only group", () => {
    const withTool = groupEvents([
      thinkingEvent("th1", "t1", "reasoning", "2024-01-01T00:00:00.000Z"),
      toolUseEvent("tool1", "t1", "2024-01-01T00:00:01.000Z"),
      { ...textEvent("a1", "t1", "answer"), ts: "2024-01-01T00:00:03.000Z" },
    ]).find((i) => i.type === "thinking") as { hadToolCall?: boolean; endedTs?: string };
    expect(withTool.endedTs).toBe("2024-01-01T00:00:03.000Z");
    expect(withTool.hadToolCall).toBe(true);

    const withoutTool = groupEvents([
      thinkingEvent("th1", "t1", "reasoning", "2024-01-01T00:00:00.000Z"),
      { ...textEvent("a1", "t1", "answer"), ts: "2024-01-01T00:00:03.000Z" },
    ]).find((i) => i.type === "thinking") as { hadToolCall?: boolean; endedTs?: string };
    expect(withoutTool.endedTs).toBe("2024-01-01T00:00:03.000Z");
    expect(withoutTool.hadToolCall).toBeFalsy();
  });
});

describe("groupEvents acp-normalize-superset (Phase 3)", () => {
  it("3.T1 — a tool_result with toolStatus in_progress and no toolResult does not erase a previously-set diffs", () => {
    const items = groupEvents([
      toolUseEvent("tc1", "t1"),
      {
        id: "r1",
        sessionId: "s1",
        ts: "",
        provider: "claude",
        kind: "tool_result",
        toolId: "tc1",
        toolDiffs: [{ path: "/a.ts", oldText: "old", newText: "new" }],
        toolStatus: "in_progress",
      },
      {
        id: "r2",
        sessionId: "s1",
        ts: "",
        provider: "claude",
        kind: "tool_result",
        toolId: "tc1",
        toolStatus: "in_progress",
      },
    ]);
    const tool = items.find((i) => i.type === "tool") as { diffs?: unknown[]; status?: string };
    expect(tool.diffs).toEqual([{ path: "/a.ts", oldText: "old", newText: "new" }]);
    expect(tool.status).toBe("in_progress");
  });

  it("a tool_result carrying server-trimmed hunks preserves their order and starts", () => {
    const hunks = [
      { path: "/a.ts", oldText: "a\n", newText: "b\n", oldStart: 10, newStart: 10 },
      { path: "/a.ts", oldText: "c\n", newText: "d\n", oldStart: 40, newStart: 40 },
    ];
    const items = groupEvents([
      toolUseEvent("tc1", "t1"),
      {
        id: "r1",
        sessionId: "s1",
        ts: "",
        provider: "opencode",
        kind: "tool_result",
        toolId: "tc1",
        toolDiffs: hunks,
        toolStatus: "completed",
      },
    ]);
    const tool = items.find((i) => i.type === "tool") as { diffs?: unknown[] };
    expect(tool.diffs).toEqual(hunks);
  });

  it("3.T2 — a mode_update event produces a status-type RenderItem", () => {
    const items = groupEvents([
      { id: "m1", sessionId: "s1", ts: "", provider: "claude", kind: "mode_update", modeId: "build" },
    ]);
    const status = items.find((i) => i.type === "status") as { text: string };
    expect(status).toBeTruthy();
    expect(status.text).toContain("build");
  });

  it("3.T4 — a text event with no text but a non-empty blocks array renders a non-empty placeholder bubble", () => {
    const items = groupEvents([
      {
        id: "b1",
        sessionId: "s1",
        ts: "",
        provider: "claude",
        kind: "text",
        role: "assistant",
        turnId: "t1",
        blocks: [{ type: "image", mimeType: "image/png", data: "abc" }],
      },
    ]);
    const assistant = items.find((i) => i.type === "assistant") as { text: string };
    expect(assistant).toBeTruthy();
    expect(assistant.text.length).toBeGreaterThan(0);
    expect(assistant.text).not.toBe("");
  });
});

/** Captures the ResizeObserver callback so a test can deliver entries by hand. */
function mockResizeObserver() {
  let captured: ((entries?: ResizeObserverEntry[]) => void) | null = null;
  class MockResizeObserver {
    constructor(cb: (entries?: ResizeObserverEntry[]) => void) {
      captured = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  return {
    trigger: (entries?: ResizeObserverEntry[]) => captured?.(entries),
    restore: () => {
      globalThis.ResizeObserver = original;
    },
  };
}

describe("MessageList queued-turn filtering (tray relocation)", () => {
  it("hides user turns listed in hiddenTurnIds from the inline log", () => {
    render(
      <MessageList
        events={[userEvent("t1", "shown msg"), userEvent("t2", "queued msg")]}
        pending={[]}
        hiddenTurnIds={new Set(["t2"])}
      />,
    );
    expect(screen.getByText("shown msg")).toBeTruthy();
    expect(screen.queryByText("queued msg")).toBeNull();
  });

  it("carries no inline queue affordances (they live in the tray now)", () => {
    render(<MessageList events={[userEvent("t1", "queued msg")]} pending={[]} hiddenTurnIds={new Set(["t1"])} />);
    expect(screen.queryByLabelText("Send now")).toBeNull();
    expect(screen.queryByLabelText("Edit queued message")).toBeNull();
    expect(screen.queryByLabelText("Cancel queued turn")).toBeNull();
  });

  it("un-hides a turn once it leaves hiddenTurnIds (dequeued → shown in log)", () => {
    const { rerender } = render(
      <MessageList events={[userEvent("t1", "now running")]} pending={[]} hiddenTurnIds={new Set(["t1"])} />,
    );
    expect(screen.queryByText("now running")).toBeNull();
    rerender(<MessageList events={[userEvent("t1", "now running")]} pending={[]} hiddenTurnIds={new Set()} />);
    expect(screen.getByText("now running")).toBeTruthy();
  });
});

function toolItem(id: string, turnId: string) {
  return { type: "tool" as const, id, toolName: "Bash", turnId, toolInput: { command: "echo" } };
}
function thinkingItem(id: string, turnId: string, text: string) {
  // `openedEmpty` mirrors what `groupEvents` records at push time for a group
  // whose first (and here only) event carries this text.
  return { type: "thinking" as const, id, turnId, text, startedTs: "", openedEmpty: text.trim().length === 0 };
}

describe("mergeToolRuns", () => {
  it("wraps even a lone tool call in a toolRun (consistent new-style rendering)", () => {
    const out = mergeToolRuns([toolItem("a", "t1")]);
    expect(out).toEqual([{ type: "toolRun", id: "a", tools: [toolItem("a", "t1")] }]);
  });

  it("does not let an empty/signature-only thinking event split an otherwise-contiguous tool run", () => {
    const out = mergeToolRuns([
      toolItem("a", "t1"),
      thinkingItem("th", "t1", ""),
      toolItem("b", "t1"),
    ]);
    expect(out).toEqual([{ type: "toolRun", id: "a", tools: [toolItem("a", "t1"), toolItem("b", "t1")] }]);
  });

  it("still splits the run when the thinking event carries real content", () => {
    const out = mergeToolRuns([
      toolItem("a", "t1"),
      thinkingItem("th", "t1", "reasoning about next step"),
      toolItem("b", "t1"),
    ]);
    expect(out.map((i) => i.type)).toEqual(["toolRun", "thinking", "toolRun"]);
  });
});

describe("MessageList consolidated working affordance (1.T5 — ThinkingHint removed)", () => {
  it("never renders .chat-thinking-hint under any prop combination", () => {
    const combos = [
      { thinking: false, turnActive: false },
      { thinking: true, turnActive: false },
      { thinking: false, turnActive: true },
      { thinking: true, turnActive: true },
    ];
    for (const props of combos) {
      const { container, unmount } = render(
        <MessageList events={[userEvent("t1", "do the thing")]} pending={[]} {...props} />,
      );
      expect(container.querySelector(".chat-thinking-hint")).toBeNull();
      unmount();
    }
  });

  it("renders WorkingIndicator during the thinking sub-state (gate widened from turnActive && !thinking to plain turnActive)", () => {
    render(<MessageList events={[userEvent("t1", "do the thing")]} pending={[]} turnActive thinking />);
    expect(screen.getByRole("status", { name: "Agent is working" })).toBeTruthy();
  });
});

describe("MessageList live thinking block suppression", () => {
  // A thinking burst mid-turn: reasoning, then a tool call, group still open.
  const liveEvents: NormalizedEvent[] = [
    userEvent("t1", "do the thing"),
    thinkingEvent("th1", "t1", "let me reason", "2024-01-01T00:00:00.000Z"),
    toolUseEvent("tu1", "t1", "2024-01-01T00:00:01.000Z"),
  ];

  it("renders nothing for a still-open thinking group while the turn is active", () => {
    const { container } = render(<MessageList events={liveEvents} pending={[]} turnActive />);
    expect(container.querySelector(".chat-thinking")).toBeNull();
    expect(screen.queryByText("let me reason")).toBeNull();
    // The tool card around it is unaffected — no gap, no placeholder.
    // Bash/Terminal rows render under the "Ran" label, not the raw tool name.
    expect(screen.getByText("Ran")).toBeTruthy();
  });

  it("renders the completed block in its original position once the group closes", () => {
    const closed: NormalizedEvent[] = [
      ...liveEvents,
      { ...textEvent("a1", "t1", "done"), ts: "2024-01-01T00:00:03.000Z" },
    ];
    const { container } = render(<MessageList events={closed} pending={[]} turnActive />);
    const block = container.querySelector(".chat-thinking");
    expect(block).toBeTruthy();
    // "Worked for", not "Thought for": a tool call ran while this group was
    // open (see `liveEvents`), so the completed label takes the tool variant.
    expect(block!.textContent).toContain("Worked for 3s");
    // Position preserved: thinking block precedes the tool card in DOM order.
    const tool = screen.getByText("Ran");
    expect(block!.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("still renders an unclosable (turnId-less) thinking group once the turn is over", () => {
    const noTurn: NormalizedEvent = {
      id: "th0",
      sessionId: "s1",
      ts: "",
      provider: "claude",
      kind: "thinking",
      text: "orphan reasoning",
    };
    const { container } = render(<MessageList events={[noTurn]} pending={[]} />);
    expect(container.querySelector(".chat-thinking")).toBeTruthy();
  });

  it("renders NOTHING for an unclosable (turnId-less) thinking group with no text", () => {
    // Empty + never-closeable: `closeOpenThinking` early-returns without a
    // turnId, so this group can never gain an `endedTs` — rendering it would
    // leave a permanent, live-looking "Thinking" label over dead content.
    const noTurnEmpty: NormalizedEvent = {
      id: "th0",
      sessionId: "s1",
      ts: "",
      provider: "claude",
      kind: "thinking",
      text: "",
    };
    const { container } = render(<MessageList events={[noTurnEmpty]} pending={[]} />);
    expect(container.querySelector(".chat-thinking")).toBeNull();
  });

  it("keeps a turnId-less (historical) thinking group visible while a DIFFERENT turn is running", () => {
    // Imported/resumed transcripts start with `currentTurnId: undefined`, so
    // pre-watermark events carry no turnId and can never be closed — they must
    // not vanish for the whole duration of every unrelated later turn.
    const orphan: NormalizedEvent = {
      id: "th0",
      sessionId: "s1",
      ts: "2024-01-01T00:00:00.000Z",
      provider: "claude",
      kind: "thinking",
      text: "orphan reasoning",
    };
    const { container } = render(
      <MessageList
        events={[
          orphan,
          userEvent("t2", "a brand new question"),
          thinkingEvent("th2", "t2", "live reasoning", "2024-01-01T00:01:00.000Z"),
        ]}
        pending={[]}
        turnActive
      />,
    );
    const blocks = container.querySelectorAll(".chat-thinking");
    // Exactly one: the orphan stays, the LIVE (t2) group is the hidden one.
    expect(blocks).toHaveLength(1);
    const userBubble = screen.getByText("a brand new question");
    expect(blocks[0]!.compareDocumentPosition(userBubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("MessageList persistent working indicator", () => {
  it("renders as the last item in the feed while a turn is active", () => {
    const { container } = render(
      <MessageList events={[userEvent("t1", "do the thing")]} pending={[]} turnActive />,
    );
    const indicator = screen.getByRole("status", { name: "Agent is working" });
    expect(indicator).toBeTruthy();
    // Last item in the list's DOM order (only the invisible bottom-scroll
    // sentinel div and the send-anchor tail may follow it).
    const list = container.querySelector(".chat-message-list")!;
    const lastMeaningfulChild = list.children[list.children.length - 3];
    expect(lastMeaningfulChild).toBe(indicator);
  });

  it("does not render while idle", () => {
    render(<MessageList events={[userEvent("t1", "do the thing")]} pending={[]} />);
    expect(screen.queryByRole("status", { name: "Agent is working" })).toBeNull();
  });

  it("3.T2 — renders the passed workingLabel text alongside the dots", () => {
    const { container } = render(
      <MessageList events={[userEvent("t1", "do the thing")]} pending={[]} turnActive workingLabel="Responding" />,
    );
    expect(screen.getByText("Responding")).toBeTruthy();
    expect(container.querySelectorAll(".chat-working-indicator__dot")).toHaveLength(3);
  });

  it("3.T2 — omits the label span entirely when no workingLabel is passed", () => {
    const { container } = render(
      <MessageList events={[userEvent("t1", "do the thing")]} pending={[]} turnActive />,
    );
    expect(container.querySelector(".chat-working-indicator__label")).toBeNull();
  });

  it("cycles dot count 1 -> 2 -> 3 -> 1 on an interval", () => {
    vi.useFakeTimers();
    try {
      render(<MessageList events={[]} pending={[]} turnActive />);
      const dotOf = () => document.querySelectorAll(".chat-working-indicator__dot--on").length;
      expect(dotOf()).toBe(1);
      act(() => vi.advanceTimersByTime(450));
      expect(dotOf()).toBe(2);
      act(() => vi.advanceTimersByTime(450));
      expect(dotOf()).toBe(3);
      act(() => vi.advanceTimersByTime(450));
      expect(dotOf()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("1.T6 — DOES render during the thinking sub-state (inverted: ThinkingHint, which used to cover this, is gone)", () => {
    render(<MessageList events={[userEvent("t1", "do the thing")]} pending={[]} turnActive thinking />);
    expect(screen.getByRole("status", { name: "Agent is working" })).toBeTruthy();
  });

  it("does not start its dot interval when the user prefers reduced motion", () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    vi.useFakeTimers();
    try {
      render(<MessageList events={[]} pending={[]} turnActive />);
      const dotOf = () => document.querySelectorAll(".chat-working-indicator__dot--on").length;
      expect(dotOf()).toBe(1);
      act(() => vi.advanceTimersByTime(2000));
      expect(dotOf()).toBe(1);
    } finally {
      vi.useRealTimers();
      window.matchMedia = originalMatchMedia;
    }
  });
});

describe("MessageList footer-resize-aware auto-scroll", () => {
  // `render()`'s own mount div is the direct parent of MessageList's root
  // (`.chat-message-list`) — exactly the "scroll container" MessageList reads
  // via `listRef.current.parentElement`, so no extra DOM wiring is needed to
  // simulate it here.

  // The distance-to-bottom is computed FRESH inside the ResizeObserver
  // callback (not from a cached scroll-listener flag — see the source
  // comment), so these tests stub `scrollHeight`/`clientHeight` directly on
  // the container and assert on `container.scrollTop`, not `scrollIntoView`
  // (which the implementation deliberately does not use for this path, to
  // avoid walking ancestor scrollables).
  it("re-scrolls to bottom when the container resizes while currently near the bottom", () => {
    const ro = mockResizeObserver();
    try {
      const { container } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
      Object.defineProperty(container, "scrollHeight", { value: 500, configurable: true });
      Object.defineProperty(container, "clientHeight", { value: 480, configurable: true });
      container.scrollTop = 0; // distance = 500 - 0 - 480 = 20, < 80 → near bottom
      act(() => ro.trigger());
      expect(container.scrollTop).toBe(500);
    } finally {
      ro.restore();
    }
  });

  it("does not force-scroll on resize when the user is currently scrolled away from the bottom", () => {
    const ro = mockResizeObserver();
    try {
      const { container } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
      Object.defineProperty(container, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(container, "clientHeight", { value: 300, configurable: true });
      container.scrollTop = 100; // distance = 1000 - 100 - 300 = 600, >= 80 → not near bottom
      fireEvent.scroll(container); // a reader's scroll always fires one: they left the live edge
      act(() => ro.trigger());
      expect(container.scrollTop).toBe(100);
    } finally {
      ro.restore();
    }
  });

  // The footer grew in one step (e.g. the task tray opening, or reduced motion): the scroller shrank, which can push
  // a reader who WAS following the live edge past the 80px threshold in a single frame.
  it("re-pins when the scroller shrank by a footer step and the reader was near the bottom before it", () => {
    const ro = mockResizeObserver();
    try {
      const { container } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
      Object.defineProperty(container, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(container, "clientHeight", { value: 400, configurable: true });
      container.scrollTop = 560; // distance 40: near the bottom
      act(() => ro.trigger()); // records the 400px height
      Object.defineProperty(container, "clientHeight", { value: 280, configurable: true }); // footer grew by 120
      act(() => ro.trigger()); // distance is now 160, but 160 - 120 < 80
      expect(container.scrollTop).toBe(1000);
    } finally {
      ro.restore();
    }
  });

  it("does not re-pin after a footer step when the reader was already scrolled well away", () => {
    const ro = mockResizeObserver();
    try {
      const { container } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
      Object.defineProperty(container, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(container, "clientHeight", { value: 400, configurable: true });
      container.scrollTop = 300; // distance 300
      fireEvent.scroll(container);
      act(() => ro.trigger());
      Object.defineProperty(container, "clientHeight", { value: 280, configurable: true });
      act(() => ro.trigger());
      expect(container.scrollTop).toBe(300);
    } finally {
      ro.restore();
    }
  });

  // a block (>= 80px) landing at the tail with no send anchor (a turn started elsewhere, or after a width
  // change dropped the anchor) grows the content with no `scroll` event. The reader was at the live edge, so the view
  // follows it, gliding at the capped speed, instead of stalling with the jump button hidden.
  describe("a block landing at the tail with no send anchor (M11)", () => {
    function setup(live = true, extra: Partial<Parameters<typeof MessageList>[0]> = {}, opened = true) {
      const ro = mockResizeObserver();
      const frames: FrameRequestCallback[] = [];
      const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
      const r = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} turnActive={live} {...extra} />);
      // Past the session-open window (`OPEN_SETTLE_MS`): content arriving now is not a load.
      const t0 = performance.now();
      const clock = opened ? vi.spyOn(performance, "now").mockImplementation(() => t0 + 2000) : null;
      const metrics = (scrollHeight: number) => {
        Object.defineProperty(r.container, "scrollHeight", { value: scrollHeight, configurable: true });
        Object.defineProperty(r.container, "clientHeight", { value: 700, configurable: true });
      };
      metrics(2000);
      r.container.scrollTop = 1300; // at the live edge
      fireEvent.scroll(r.container);
      /** Run frames, returning every per-frame scrollTop step. */
      const run = () => {
        const steps: number[] = [];
        let guard = 0;
        while (frames.length && guard++ < 200) {
          const before = r.container.scrollTop;
          frames.shift()!(performance.now() + guard * 16);
          steps.push(r.container.scrollTop - before);
        }
        return steps;
      };
      return { ...r, ro, frames, metrics, run, restore: () => (raf.mockRestore(), clock?.mockRestore(), ro.restore()) };
    }

    it("a diagram (+512px) landing mid-stream: the view glides onto the new end, no step over 48px", () => {
      const s = setup();
      try {
        s.metrics(2512);
        act(() => s.ro.trigger());
        expect(s.container.scrollTop).toBe(1300); // not jumped in one frame
        const steps = s.run();
        expect(s.container.scrollTop).toBe(1812);
        expect(Math.max(...steps)).toBeLessThanOrEqual(48);
        expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
        expect(screen.queryByRole("button", { name: "Jump to latest message" })).toBeNull();
      } finally {
        s.restore();
      }
    });

    it("a code block (+81px) then a diagram (+512px) landing during the glide: it follows both", () => {
      const s = setup();
      try {
        s.metrics(2081);
        act(() => s.ro.trigger());
        s.frames.shift()!(performance.now());
        s.metrics(2593); // lands a frame later: the glide re-reads the end
        act(() => s.ro.trigger());
        const steps = s.run();
        expect(s.container.scrollTop).toBe(1893);
        expect(Math.max(...steps)).toBeLessThanOrEqual(48);
      } finally {
        s.restore();
      }
    });

    it("the reader leaving during the glide stops it and shows the jump button", () => {
      const s = setup();
      try {
        s.metrics(2512);
        act(() => s.ro.trigger());
        s.frames.shift()!(performance.now());
        act(() => {
          s.container.dispatchEvent(new Event("wheel"));
          s.container.scrollTop = 600;
          fireEvent.scroll(s.container);
        });
        s.run();
        expect(s.container.scrollTop).toBe(600);
        expect(screen.getByRole("button", { name: "Jump to latest message" })).toBeTruthy();
      } finally {
        s.restore();
      }
    });

    it("a diagram taller than two viewports (a phone) still glides", () => {
      const s = setup();
      try {
        s.metrics(3500); // +1500 > 2 x 700, <= 4 x 700
        act(() => s.ro.trigger());
        expect(s.container.scrollTop).toBe(1300);
        const steps = s.run();
        expect(s.container.scrollTop).toBe(2800);
        expect(Math.max(...steps)).toBeLessThanOrEqual(48);
      } finally {
        s.restore();
      }
    });

    // who moved the view is decided in one place (`settleScroll`): our own writes are recorded; any other
    // position is foreign and wins, even when the observer sees a growth before that move's `scroll` event.
    it("a turn-key jump in the frame the content grows is never glided back", async () => {
      const navRef = { current: null as import("./messageNav").MessageNav | null };
      const s = setup(true, { navRef });
      const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function () {
        s.container.scrollTop = 500; // Alt+Up lands here...
        s.metrics(2034); // ...while the reply grows in the same frame, and the observer runs before the scroll event
        s.ro.trigger();
      });
      try {
        await act(async () => {
          await navRef.current!.scrollToAnchor("u:t1");
        });
        s.run();
        fireEvent.scroll(s.container); // the jump's event, late
        s.run();
        expect(s.container.scrollTop).toBe(500);
        expect(screen.getByRole("button", { name: "Jump to latest message" })).toBeTruthy();
      } finally {
        into.mockRestore();
        s.restore();
      }
    });

    // a find/outline jump to the first row lands at scrollTop 0. The re-attach guard ("scrollTop 0 and we
    // last wrote > 0" = a DOM move's silent reset) restored the old position in the same task.
    it("a jump to the first row (scrollTop 0) while the content grows stays there (growth only)", async () => {
      const navRef = { current: null as import("./messageNav").MessageNav | null };
      const s = setup(true, { navRef });
      const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function () {
        s.container.scrollTop = 0; // the first row is at the very top
        s.metrics(2034); // the reply grows in the same frame: only the list's box changed
        s.ro.trigger([{ target: s.container.firstElementChild } as unknown as ResizeObserverEntry]);
      });
      try {
        await act(async () => {
          await navRef.current!.scrollToAnchor("u:t1");
        });
        s.run();
        fireEvent.scroll(s.container);
        s.run();
        expect(s.container.scrollTop).toBe(0);
        expect(screen.getByRole("button", { name: "Jump to latest message" })).toBeTruthy();
      } finally {
        into.mockRestore();
        s.restore();
      }
    });

    it("a jump to the first row stays there even when the scroller's own box resizes in that frame", async () => {
      const navRef = { current: null as import("./messageNav").MessageNav | null };
      const s = setup(true, { navRef });
      const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function () {
        s.container.scrollTop = 0;
      });
      try {
        await act(async () => {
          await navRef.current!.scrollToAnchor("u:t1");
        });
        // Later in the same task the observer reports a growth AND the scroller's own box (the composer resized): the
        // jump's position was adopted, so this is not a DOM move's silent reset.
        s.metrics(2034);
        act(() => s.ro.trigger([{ target: s.container } as unknown as ResizeObserverEntry]));
        s.run();
        fireEvent.scroll(s.container);
        s.run();
        expect(s.container.scrollTop).toBe(0);
      } finally {
        into.mockRestore();
        s.restore();
      }
    });

    it("a foreign move the observer sees before its scroll event wins over the follow (no nav hook)", () => {
      const s = setup();
      try {
        s.container.scrollTop = 500; // a scrollbar drag / an outside writer: no event yet
        s.metrics(2512); // a diagram lands in the same frame
        act(() => s.ro.trigger());
        s.run();
        expect(s.container.scrollTop).toBe(500);
        expect(screen.getByRole("button", { name: "Jump to latest message" })).toBeTruthy();
      } finally {
        s.restore();
      }
    });

    it("cold open: our own pin's scroll event arriving after the content grew again keeps the reader at the bottom", () => {
      const s = setup(false, {}, false); // still opening: content arriving is a load and snaps
      // A real scroller clamps scrollTop to scrollHeight - clientHeight (jsdom does not).
      let st = s.container.scrollTop;
      Object.defineProperty(s.container, "scrollTop", {
        configurable: true,
        get: () => st,
        set: (v: number) => {
          st = Math.max(0, Math.min(v, s.container.scrollHeight - s.container.clientHeight));
        },
      });
      const onAtBottomChange = vi.fn();
      s.rerender(<MessageList events={[userEvent("t1", "hi")]} pending={[]} onAtBottomChange={onAtBottomChange} />);
      try {
        s.metrics(2040); // first step of the open
        act(() => s.ro.trigger());
        expect(s.container.scrollTop).toBe(1340);
        s.metrics(2524); // second step, ~23 ms later: +484
        fireEvent.scroll(s.container); // the event of our own pin, at 1340: 484 px from the new end
        expect(onAtBottomChange).not.toHaveBeenCalledWith(false);
        expect(screen.queryByRole("button", { name: "Jump to latest message" })).toBeNull();
        act(() => s.ro.trigger());
        expect(s.container.scrollTop).toBe(1824); // at the bottom
      } finally {
        s.restore();
      }
    });

    it("outside a live turn (a diagram rendering just after the turn ended) it glides too", () => {
      const s = setup(false);
      try {
        s.metrics(2287); // +287
        act(() => s.ro.trigger());
        expect(s.container.scrollTop).toBe(1300);
        const steps = s.run();
        expect(s.container.scrollTop).toBe(1587);
        expect(Math.max(...steps)).toBeLessThanOrEqual(48);
      } finally {
        s.restore();
      }
    });

    it("a message from elsewhere (+152px) arriving before the turn goes live glides, not one frame", () => {
      const s = setup(false);
      try {
        s.metrics(2152);
        s.rerender(<MessageList events={[userEvent("t1", "hi"), userEvent("t2", "from my phone")]} pending={[]} />);
        expect(s.container.scrollTop).toBe(1300);
        const steps = s.run();
        expect(s.container.scrollTop).toBe(1452);
        expect(Math.max(...steps)).toBeLessThanOrEqual(48);
      } finally {
        s.restore();
      }
    });

    it("a step under the 80px threshold (+63px) glides too, not one frame", () => {
      const s = setup();
      try {
        s.metrics(2063);
        act(() => s.ro.trigger());
        expect(s.container.scrollTop).toBe(1300);
        const steps = s.run();
        expect(s.container.scrollTop).toBe(1363);
        expect(Math.max(...steps)).toBeLessThanOrEqual(48);
      } finally {
        s.restore();
      }
    });

    it("while the session is still opening, or past four viewports (a load), it snaps as before", () => {
      const opening = setup(true, {}, false);
      try {
        opening.metrics(2512);
        act(() => opening.ro.trigger());
        expect(opening.container.scrollTop).toBe(2512);
      } finally {
        opening.restore();
      }
      cleanup();
      const s = setup(true);
      try {
        s.container.scrollTop = 1812;
        fireEvent.scroll(s.container);
        s.metrics(5500); // +2988 > 4 x 700
        act(() => s.ro.trigger());
        expect(s.container.scrollTop).toBe(5500);
      } finally {
        s.restore();
      }
    });
  });

  // Moving a scroller (or an ancestor) in the DOM — what React does to a keyed
  // panel that changes position when the agent/tool split flips orientation —
  // makes the browser zero its `scrollTop` with NO `scroll` event. The only
  // signal is the size change waking the ResizeObserver.
  describe("scrollTop silently reset by a DOM move (orientation flip)", () => {
    function setup(ro: ReturnType<typeof mockResizeObserver>) {
      const { container } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
      Object.defineProperty(container, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(container, "clientHeight", { value: 300, configurable: true });
      return { container, ro };
    }

    it("restores the reading position when the reader was scrolled up in history", () => {
      const ro = mockResizeObserver();
      try {
        const { container } = setup(ro);
        container.scrollTop = 250; // distance = 450 → away from the bottom
        fireEvent.scroll(container);
        container.scrollTop = 0; // the move's silent reset (no scroll event)
        act(() => ro.trigger([{ target: container } as unknown as ResizeObserverEntry])); // the scroller's own box changed
        expect(container.scrollTop).toBe(250);
      } finally {
        ro.restore();
      }
    });

    it("returns to the live edge when the reader was following it", () => {
      const ro = mockResizeObserver();
      try {
        const { container } = setup(ro);
        container.scrollTop = 700; // distance = 0 → at the bottom
        fireEvent.scroll(container);
        container.scrollTop = 0;
        act(() => ro.trigger([{ target: container } as unknown as ResizeObserverEntry]));
        expect(container.scrollTop).toBe(1000);
      } finally {
        ro.restore();
      }
    });

    it("keeps following the live edge when a resize reflow pushes the bottom out of reach", () => {
      const ro = mockResizeObserver();
      try {
        const { container } = setup(ro);
        container.scrollTop = 700; // at the bottom (1000 - 300)
        fireEvent.scroll(container);
        // The pane narrows: content reflows taller under the same scrollTop.
        Object.defineProperty(container, "scrollHeight", { value: 1800, configurable: true });
        act(() => ro.trigger([{ target: container } as unknown as ResizeObserverEntry]));
        expect(container.scrollTop).toBe(1800);
      } finally {
        ro.restore();
      }
    });

    it("does not yank a reader who is away from the bottom when the pane resizes", () => {
      const ro = mockResizeObserver();
      try {
        const { container } = setup(ro);
        container.scrollTop = 250;
        fireEvent.scroll(container); // away from the bottom
        Object.defineProperty(container, "scrollHeight", { value: 1800, configurable: true });
        act(() => ro.trigger([{ target: container } as unknown as ResizeObserverEntry]));
        expect(container.scrollTop).toBe(250);
      } finally {
        ro.restore();
      }
    });

    it("leaves a genuine scroll to the top alone", () => {
      const ro = mockResizeObserver();
      try {
        const { container } = setup(ro);
        container.scrollTop = 250;
        fireEvent.scroll(container);
        container.scrollTop = 0; // the user scrolled up to the very top…
        fireEvent.scroll(container); // …which, unlike a move, DOES fire a scroll event
        act(() => ro.trigger());
        expect(container.scrollTop).toBe(0);
      } finally {
        ro.restore();
      }
    });
  });
});

describe("MessageList primary scroll effect — atBottom guard + jump-to-bottom (Phase 2)", () => {
  // Same rationale as the resize-effect tests above: stub scrollHeight/
  // clientHeight on the render container (which IS `listRef.current.parentElement`),
  // and assert on `container.scrollTop` directly.
  function stubMetrics(container: HTMLElement, scrollHeight: number, clientHeight: number) {
    Object.defineProperty(container, "scrollHeight", { value: scrollHeight, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: clientHeight, configurable: true });
  }

  it("2.T5 — fresh mount with no prior scroll event snaps to bottom (default atBottom = true)", () => {
    // Stub BEFORE mounting (via RTL's `container` option) so the very first
    // render's layout effect — not a later rerender — is what's observed.
    const mountDiv = document.createElement("div");
    document.body.appendChild(mountDiv);
    stubMetrics(mountDiv, 777, 300);
    mountDiv.scrollTop = 0;
    try {
      render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />, { container: mountDiv });
      expect(mountDiv.scrollTop).toBe(777);
    } finally {
      document.body.removeChild(mountDiv);
    }
  });

  it("2.T2 — content change while atBottom is true (never scrolled away) DOES set scrollTop = scrollHeight", () => {
    const { container, rerender } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
    stubMetrics(container, 900, 300);
    container.scrollTop = 0;
    // No `scroll` event fired — atBottomRef stays at its default `true`.
    rerender(<MessageList events={[userEvent("t1", "hi"), userEvent("t2", "hi again")]} pending={[]} />);
    expect(container.scrollTop).toBe(900);
  });

  it("2.T1 — content change while atBottom is false (user scrolled away) does NOT set scrollTop", () => {
    const { container, rerender } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
    stubMetrics(container, 1000, 300);
    container.scrollTop = 0; // distance = 1000 - 0 - 300 = 700 → far from bottom
    fireEvent.scroll(container); // atBottomRef -> false
    container.scrollTop = 123; // distinct sentinel value the effect must NOT overwrite
    rerender(<MessageList events={[userEvent("t1", "hi"), userEvent("t2", "hi again")]} pending={[]} />);
    expect(container.scrollTop).toBe(123);
  });

  it("2.T3b — an own send that lands as the daemon's user event (no optimistic bubble) is anchored too", () => {
    const reduce = vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    try {
      const { container, rerender } = render(<MessageList sessionId="s-ev" events={[userEvent("t1", "hi")]} pending={[]} />);
      // Content ends just after the new bubble (1000..1040): the anchored view (850..1150) holds all of it.
      stubMetrics(container, 1100, 300);
      container.scrollTop = 0;
      fireEvent.scroll(container);
      const proto = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.dataset.rowIndex === "1") return { top: 1000, left: 0, width: 100, height: 40, bottom: 1040, right: 100, x: 0, y: 1000, toJSON() {} } as DOMRect;
        return proto.call(this);
      });
      armSend("s-ev");
      rerender(<MessageList sessionId="s-ev" events={[userEvent("t1", "hi"), userEvent("t2", "mine")]} pending={[]} />);
      expect(container.scrollTop).toBe(850); // 1000 - 300 * 0.5
      // The send was recognised once: a later user row is not anchored as the same send again.
      expect(hasArmedSend("s-ev")).toBe(false);
    } finally {
      reduce.mockRestore();
      vi.restoreAllMocks();
      __resetSendForTests();
    }
  });

  it("an own send whose new row is not mounted yet (virtualized) still ends the send: it jumps to the bottom", () => {
    const { container, rerender } = render(<MessageList sessionId="s-nr" events={[userEvent("t1", "hi")]} pending={[]} />);
    stubMetrics(container, 1100, 300);
    container.scrollTop = 0;
    fireEvent.scroll(container);
    const qs = Element.prototype.querySelector;
    const miss = vi.spyOn(Element.prototype, "querySelector").mockImplementation(function (this: Element, sel: string) {
      return sel === '[data-row-index="1"]' ? null : qs.call(this, sel);
    });
    try {
      armSend("s-nr");
      rerender(<MessageList sessionId="s-nr" events={[userEvent("t1", "hi"), userEvent("t2", "mine")]} pending={[]} />);
      expect(container.scrollTop).toBe(1100);
      // Not left armed: a later upward move by the reader must not be taken for the browser's clamp.
      expect(hasArmedSend("s-nr")).toBe(false);
    } finally {
      miss.mockRestore();
      __resetSendForTests();
    }
  });

  // on a phone with a 3-line prompt the composer collapsed (viewport 224 -> 320) a layout BEFORE the user
  // row landed; the browser clamped the view 96px back and the lift started from there.
  it("an own send whose composer collapses before its row lands never steps backward", () => {
    const reduce = vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    const ro = mockResizeObserver();
    try {
      const { container: c, rerender } = render(<MessageList sessionId="s-col" events={[userEvent("t1", "hi")]} pending={[]} />);
      // A container that lays out like a browser: the tail counts in scrollHeight and every write is clamped.
      const tailPx = () => parseFloat((c.querySelector(".chat-send-tail") as HTMLElement | null)?.style.height ?? "") || 0;
      let content = 1000;
      let ch = 224;
      let st = 0;
      Object.defineProperty(c, "clientHeight", { get: () => ch, configurable: true });
      Object.defineProperty(c, "scrollHeight", { get: () => content + tailPx(), configurable: true });
      Object.defineProperty(c.querySelector(".chat-send-tail")!, "offsetHeight", { get: tailPx, configurable: true });
      Object.defineProperty(c, "scrollTop", {
        get: () => st,
        set: (v: number) => (st = Math.max(0, Math.min(v, content + tailPx() - ch))),
        configurable: true,
      });
      c.scrollTop = 776; // at the bottom
      fireEvent.scroll(c);
      act(() => ro.trigger([{ target: c } as unknown as ResizeObserverEntry])); // the observer knows the 224px viewport
      expect(c.scrollTop).toBe(776);
      const seen: number[] = [];
      armSend("s-col");
      // The composer collapses: the viewport grows by 96px and the browser clamps the view to the new end (680).
      ch = 320;
      st = Math.min(st, content + tailPx() - ch);
      act(() => ro.trigger([{ target: c } as unknown as ResizeObserverEntry]));
      seen.push(c.scrollTop);
      expect(c.scrollTop).toBe(776); // held with the tail before paint
      expect(tailPx()).toBe(96); // 776 + 320 - 1000
      fireEvent.scroll(c); // the late event of that write is ours
      // The row lands: the send anchor takes over the tail and lifts forward only.
      content = 1040;
      const proto = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("chat-pending")) {
          const top = 1000 - st;
          return { top, left: 0, width: 100, height: 40, bottom: top + 40, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
        }
        return proto.call(this);
      });
      rerender(
        <MessageList
          sessionId="s-col"
          events={[userEvent("t1", "hi")]}
          pending={[{ turnId: "p1", message: "line 1\nline 2\nline 3", attachments: [], queued: false }]}
        />,
      );
      seen.push(c.scrollTop);
      expect(c.scrollTop).toBe(840); // bubble at 1000 - 50% of 320
      expect(Math.min(...seen)).toBeGreaterThanOrEqual(776);
    } finally {
      ro.restore();
      reduce.mockRestore();
      vi.restoreAllMocks();
      __resetSendForTests();
    }
  });

  // a prompt that WRAPS to 2 lines (no Shift+Enter): the composer collapse (296 -> 320) and the row land
  // in the same frame. The browser clamped in an intermediate layout (-24px) and, the row having landed, the view was
  // no longer at the end, so the pre-row hold never engaged and the lift started from the clamped position.
  it("an own send whose composer collapse and row land in the same frame never steps backward", () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
    const ro = mockResizeObserver();
    try {
      const { container: c, rerender } = render(<MessageList sessionId="s-wrap" events={[userEvent("t1", "hi")]} pending={[]} />);
      const tailPx = () => parseFloat((c.querySelector(".chat-send-tail") as HTMLElement | null)?.style.height ?? "") || 0;
      let content = 1000;
      let ch = 296;
      let st = 0;
      Object.defineProperty(c, "clientHeight", { get: () => ch, configurable: true });
      Object.defineProperty(c, "scrollHeight", { get: () => content + tailPx(), configurable: true });
      Object.defineProperty(c.querySelector(".chat-send-tail")!, "offsetHeight", { get: tailPx, configurable: true });
      Object.defineProperty(c, "scrollTop", {
        get: () => st,
        set: (v: number) => (st = Math.max(0, Math.min(v, content + tailPx() - ch))),
        configurable: true,
      });
      c.scrollTop = 704; // at the bottom (1000 - 296)
      fireEvent.scroll(c);
      act(() => ro.trigger([{ target: c } as unknown as ResizeObserverEntry]));
      expect(c.scrollTop).toBe(704);
      armSend("s-wrap");
      // One frame: the composer collapses (+24 viewport) in a layout where the browser clamps (704 -> 680)...
      ch = 320;
      st = Math.min(st, content - ch);
      expect(st).toBe(680);
      // ...and the row lands in the same frame (+142), so by the time the list anchors the view is not at the end.
      content = 1142;
      const proto = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("chat-pending")) {
          const top = 1010 - st;
          return { top, left: 0, width: 100, height: 60, bottom: top + 60, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
        }
        return proto.call(this);
      });
      rerender(
        <MessageList
          sessionId="s-wrap"
          events={[userEvent("t1", "hi")]}
          pending={[{ turnId: "p1", message: "Reply with exactly: ok(line two of the prompt)(line three of the prompt)", attachments: [], queued: false }]}
        />,
      );
      act(() => ro.trigger([{ target: c } as unknown as ResizeObserverEntry]));
      const seen = [c.scrollTop];
      const t0 = performance.now();
      let guard = 0;
      while (frames.length && guard++ < 200) {
        frames.shift()!(t0 + guard * 16);
        seen.push(c.scrollTop);
      }
      // The first painted position is where the reader was, and every step after it is forward.
      expect(seen[0]).toBe(704);
      const steps = seen.slice(1).map((v, i) => v - seen[i]!);
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
      expect(c.scrollTop).toBe(850); // bubble at 1010 - 50% of 320
    } finally {
      raf.mockRestore();
      ro.restore();
      vi.restoreAllMocks();
      __resetSendForTests();
    }
  });

  // the same frame ALSO changes the scroller's width: the new row makes a short chat overflow, so the
  // classic scrollbar appears (phone 386 -> 380). The browser's order is: layout (collapse + clamp + row), then the
  // clamp's `scroll` event, then the ResizeObserver. The width-change logic (ignore that scroll, re-derive the held
  // block) must stand down for an own send: the armed position wins.
  it.each([
    { name: "phone, short chat", content0: 652, ch0: 452, content1: 740, ch1: 604, bubble: 660, w0: 386, w1: 380 },
    { name: "desktop", content0: 1000, ch0: 296, content1: 1142, ch1: 320, bubble: 1010, w0: 1440, w1: 1425 },
    // The clamp's `scroll` event is handled before the landing commit, with the row's height already in the content: the
    // clamped position is no longer at the end, so it read as a reader's move and the landing had nothing to restore.
    { name: "phone, clamp event first", content0: 652, ch0: 452, content1: 740, ch1: 604, bubble: 660, w0: 386, w1: 380, clampFirst: true },
    { name: "desktop, clamp event first", content0: 7765, ch0: 575, content1: 8101, ch1: 703, bubble: 7790, w0: 1225, w1: 1210, clampFirst: true },
    // The previous reply's line scroll is still gliding when the send lands (the clamp's `scroll` event not dispatched
    // yet): cancelling it settles the scroll, and that must not read the collapse's clamp as the reader's move (the
    // measured -128px, desktop).
    { name: "desktop, follow gliding", content0: 7765, ch0: 575, content1: 8101, ch1: 703, bubble: 7790, w0: 1225, w1: 1225, gliding: true },
    { name: "phone, follow gliding", content0: 652, ch0: 452, content1: 760, ch1: 604, bubble: 680, w0: 380, w1: 380, gliding: true },
  ])("an own send whose collapse, clamp, row and scrollbar land in one frame never steps backward ($name)", (g) => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
    const ro = mockResizeObserver();
    try {
      const { container: c, rerender } = render(<MessageList sessionId="s-sb" events={[userEvent("t1", "hi")]} pending={[]} />);
      const tailPx = () => parseFloat((c.querySelector(".chat-send-tail") as HTMLElement | null)?.style.height ?? "") || 0;
      let content = g.content0;
      let ch = g.ch0;
      let w = g.w0;
      let st = 0;
      Object.defineProperty(c, "clientHeight", { get: () => ch, configurable: true });
      Object.defineProperty(c, "clientWidth", { get: () => w, configurable: true });
      Object.defineProperty(c, "scrollHeight", { get: () => content + tailPx(), configurable: true });
      Object.defineProperty(c.querySelector(".chat-send-tail")!, "offsetHeight", { get: tailPx, configurable: true });
      Object.defineProperty(c, "scrollTop", {
        get: () => st,
        set: (v: number) => (st = Math.max(0, Math.min(v, content + tailPx() - ch))),
        configurable: true,
      });
      act(() => ro.trigger([{ target: c } as unknown as ResizeObserverEntry])); // the observer knows the width
      let start = g.content0 - g.ch0;
      c.scrollTop = start; // at the bottom
      fireEvent.scroll(c);
      act(() => ro.trigger([{ target: c } as unknown as ResizeObserverEntry]));
      expect(c.scrollTop).toBe(start);
      const events = "gliding" in g ? [userEvent("t1", "hi"), textEvent("x1", "t1", "a reply line")] : [userEvent("t1", "hi")];
      if ("gliding" in g) {
        const realNow = performance.now.bind(performance);
        vi.spyOn(performance, "now").mockImplementation(() => realNow() + 60_000); // past the open settle (no snap)
        content += 20; // a paced reply line: the follow eases onto it
        rerender(<MessageList sessionId="s-sb" events={events} pending={[]} turnActive />);
        frames.shift()!(performance.now() + 16);
        expect(c.scrollTop).toBeGreaterThan(start); // mid-glide
        expect(c.scrollTop).toBeLessThan(start + 20);
        start = c.scrollTop;
      }
      armSend("s-sb");
      // One frame: the composer collapses, the browser clamps, the row lands and the scrollbar appears.
      ch = g.ch1;
      st = Math.min(st, content - ch);
      content = g.content1;
      w = g.w1;
      const proto = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("chat-pending")) {
          const top = g.bubble - st;
          return { top, left: 0, width: 100, height: 60, bottom: top + 60, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
        }
        return proto.call(this);
      });
      if ("clampFirst" in g) fireEvent.scroll(c);
      rerender(
        <MessageList
          sessionId="s-sb"
          events={events}
          pending={[{ turnId: "p1", message: "a prompt long enough to wrap onto a second line of the composer", attachments: [], queued: false }]}
        />,
      );
      fireEvent.scroll(c); // the clamp's event (before the observer, at the new width)
      act(() => ro.trigger([{ target: c } as unknown as ResizeObserverEntry]));
      const seen = [c.scrollTop];
      const t0 = performance.now();
      let guard = 0;
      while (frames.length && guard++ < 200) {
        frames.shift()!(t0 + guard * 16);
        seen.push(c.scrollTop);
      }
      expect(seen[0]).toBe(start); // the first painted position is where the reader was
      const steps = seen.slice(1).map((v, i) => v - seen[i]!);
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
      expect(Math.abs(c.scrollTop - (g.bubble - g.ch1 / 2))).toBeLessThanOrEqual(1); // the bubble at the anchor line
    } finally {
      raf.mockRestore();
      ro.restore();
      vi.restoreAllMocks();
      __resetSendForTests();
    }
  });

  // sends 2 and 3 go out while the first send's lift (400 ms) or its hold (900 / 1200 ms) is still
  // running, during the turn (so they are not armed and land no row here). Each one's composer expands (paste) then
  // collapses (Enter): the viewport grows past the view, the browser clamps it to the old end, and the lift's next
  // frame read that clamp as a foreign move and cancelled, dropping the send's follow (the view was left short with
  // "Jump to latest" showing); the resize pass then read it as the reader's move once the tail had grown. Sampled
  // after each frame's resize pass (what paints): never backward, and the bubble ends at the anchor line.
  it.each([
    { name: "phone", content0: 652, ch0: 452, content1: 740, ch1: 604, bubble: 660 },
    { name: "desktop", content0: 7765, ch0: 575, content1: 8101, ch1: 703, bubble: 7790 },
  ].flatMap((g) => [400, 900, 1200].map((gap) => ({ ...g, gap }))))(
    "sends 2 and 3 $gap ms apart, into the first send's lift/hold, never step backward ($name)",
    (g) => {
      const frames: FrameRequestCallback[] = [];
      const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
      const ro = mockResizeObserver();
      try {
        const events = [userEvent("t1", "hi")];
        const { container: c, rerender } = render(<MessageList sessionId="s-b2b" events={events} pending={[]} />);
        const tailPx = () => parseFloat((c.querySelector(".chat-send-tail") as HTMLElement | null)?.style.height ?? "") || 0;
        let content = g.content0;
        let ch = g.ch0;
        let st = 0;
        const end = () => Math.max(0, content + tailPx() - ch);
        Object.defineProperty(c, "clientHeight", { get: () => ch, configurable: true });
        Object.defineProperty(c, "clientWidth", { get: () => 400, configurable: true });
        Object.defineProperty(c, "scrollHeight", { get: () => content + tailPx(), configurable: true });
        Object.defineProperty(c.querySelector(".chat-send-tail")!, "offsetHeight", { get: tailPx, configurable: true });
        // The browser clamps on layout: any read after the viewport grew sees the clamped position.
        Object.defineProperty(c, "scrollTop", {
          get: () => (st = Math.max(0, Math.min(st, end()))),
          set: (v: number) => (st = Math.max(0, Math.min(v, end()))),
          configurable: true,
        });
        const resize = () => act(() => ro.trigger([{ target: c } as unknown as ResizeObserverEntry]));
        resize();
        c.scrollTop = g.content0 - g.ch0;
        fireEvent.scroll(c);
        resize();
        // Send 1 (armed, idle): the composer collapses and the row lands in one frame.
        armSend("s-b2b");
        ch = g.ch1;
        content = g.content1;
        const proto = HTMLElement.prototype.getBoundingClientRect;
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
          if (this.classList.contains("chat-pending")) {
            const top = g.bubble - c.scrollTop; // read through the (clamping) layout, like the browser
            return { top, left: 0, width: 100, height: 60, bottom: top + 60, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
          }
          if (this.classList.contains("chat-working-indicator")) {
            const top = g.bubble + 70 - c.scrollTop; // the reply has not started: the indicator sits under the bubble
            return { top, left: 0, width: 100, height: 30, bottom: top + 30, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
          }
          return proto.call(this);
        });
        rerender(
          <MessageList
            sessionId="s-b2b"
            events={events}
            pending={[{ turnId: "p1", message: "a prompt long enough to wrap onto a second line", attachments: [], queued: false }]}
            turnActive
          />,
        );
        resize();
        const painted = [c.scrollTop];
        const t0 = performance.now();
        let f = 0;
        const frame = () => {
          f++;
          const cb = frames.shift();
          if (cb) cb(t0 + f * 16);
          resize(); // the resize pass of the same frame, before paint
          fireEvent.scroll(c); // the frame's scroll event (a clamp's, if any)
          painted.push(c.scrollTop);
        };
        const runFor = (ms: number) => {
          for (let i = 0; i < Math.round(ms / 16); i++) frame();
        };
        for (let k = 0; k < 2; k++) {
          runFor(g.gap);
          ch = g.ch0; // the next prompt is pasted: the composer grows, the viewport shrinks
          frame();
          ch = g.ch1; // Enter: the composer collapses, the viewport grows past the view
          frame();
        }
        runFor(1500);
        const steps = painted.slice(1).map((v, i) => v - painted[i]!);
        expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
        expect(Math.abs(c.scrollTop - (g.bubble - g.ch1 / 2))).toBeLessThanOrEqual(1); // still on the anchor line
        expect(c.querySelector(".chat-jump-to-bottom")).toBeNull(); // the follow was never dropped
      } finally {
        raf.mockRestore();
        ro.restore();
        vi.restoreAllMocks();
        __resetSendForTests();
      }
    },
  );

  it("a long send lift snaps to within half a viewport, then glides the rest (no streaking frames)", () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
    try {
      const { container, rerender } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
      stubMetrics(container, 1000, 300);
      container.scrollTop = 0;
      fireEvent.scroll(container);
      stubMetrics(container, 1200, 300);
      const proto = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("chat-pending")) return { top: 1100, left: 0, width: 100, height: 40, bottom: 1140, right: 100, x: 0, y: 1100, toJSON() {} } as DOMRect;
        return proto.call(this);
      });
      rerender(<MessageList events={[userEvent("t1", "hi")]} pending={[{ turnId: "p1", message: "just sent", attachments: [], queued: false }]} />);
      // Target 950, 950px away: snapped to half a viewport (150px) short of it, the rest glides.
      expect(container.scrollTop).toBe(800);
      const seen = [container.scrollTop];
      const t0 = performance.now();
      let guard = 0;
      while (frames.length && guard++ < 100) {
        frames.shift()!(t0 + guard * 16);
        seen.push(container.scrollTop);
      }
      expect(container.scrollTop).toBe(950);
      const steps = seen.slice(1).map((v, i) => v - seen[i]!);
      expect(Math.max(...steps)).toBeLessThanOrEqual(150);
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    } finally {
      raf.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("2.T3 — own send anchors the new bubble at --vs-anchor of the viewport (not the bottom), even when atBottom is false", () => {
    const reduce = vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    try {
      const { container, rerender } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
      stubMetrics(container, 1000, 300);
      container.scrollTop = 0;
      fireEvent.scroll(container); // atBottomRef -> false
      stubMetrics(container, 1200, 300); // content grew further (the new pending bubble)
      const proto = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("chat-pending")) return { top: 1100, left: 0, width: 100, height: 40, bottom: 1140, right: 100, x: 0, y: 1100, toJSON() {} } as DOMRect;
        return proto.call(this);
      });
      rerender(
        <MessageList
          events={[userEvent("t1", "hi")]}
          pending={[{ turnId: "p1", message: "just sent", attachments: [], queued: false }]}
        />,
      );
      // bubble top (1100) - 50% of the 300px viewport = 950; reduced motion jumps straight there.
      expect(container.scrollTop).toBe(950);
      // The tail pads the end so the bubble can sit at the anchor: 950 + 300 - 1200 = 50px.
      expect((container.querySelector(".chat-send-tail") as HTMLElement).style.height).toBe("50px");
    } finally {
      reduce.mockRestore();
      vi.restoreAllMocks();
    }
  });

  describe("send anchor holds through the reply (M5)", () => {
    const pending = [{ turnId: "p1", message: "just sent", attachments: [], queued: false }];
    // Anchored like 2.T3: bubble top 1100, viewport 300 -> target 950; content end without tail is `scrollHeight`
    // (jsdom: the tail has no layout height). The working indicator's top is `indicatorTop` (the reply's end).
    const motion = { reduce: true };
    function setup(extra: Partial<Parameters<typeof MessageList>[0]> = {}) {
      motion.reduce = true;
      const reduce = vi.spyOn(window, "matchMedia").mockImplementation(
        (q: string) => ({ matches: motion.reduce && q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
      );
      const geo = { indicatorTop: 0 };
      const proto = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("chat-pending")) return { top: 1100, left: 0, width: 100, height: 40, bottom: 1140, right: 100, x: 0, y: 1100, toJSON() {} } as DOMRect;
        // Viewport-relative: the scroller's own top is 0, so content y = top + scrollTop.
        if (this.classList.contains("chat-working-indicator")) {
          const top = geo.indicatorTop - (this.closest(".chat-message-list")!.parentElement as HTMLElement).scrollTop;
          return { top, left: 0, width: 100, height: 30, bottom: top + 30, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
        }
        return proto.call(this);
      });
      const r = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} {...extra} />);
      stubMetrics(r.container, 1200, 300);
      r.rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} {...extra} />);
      expect(r.container.scrollTop).toBe(950);
      const tail = () => (r.container.querySelector(".chat-send-tail") as HTMLElement).style.height;
      return { ...r, geo, tail, restore: () => (reduce.mockRestore(), vi.restoreAllMocks()) };
    }

    it("a reply that fits does not move the view, even when the working indicator overflows the bottom edge", () => {
      const { container, rerender, geo, restore } = setup();
      try {
        // Reply + indicator: content end 1292 > 950 + 300, but the reply itself ends at 1240 (fits).
        geo.indicatorTop = 1240;
        stubMetrics(container, 1292, 300);
        rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} turnActive />);
        expect(container.scrollTop).toBe(950);
      } finally {
        restore();
      }
    });

    it("when content shrinks (the indicator goes) the tail grows back and the view stays put", () => {
      const { container, rerender, geo, tail, restore } = setup();
      try {
        geo.indicatorTop = 1240;
        stubMetrics(container, 1292, 300);
        rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} turnActive />);
        stubMetrics(container, 1240, 300);
        rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} />);
        expect(container.scrollTop).toBe(950);
        expect(tail()).toBe("10px"); // 950 + 300 - 1240
      } finally {
        restore();
      }
    });

    it("follows once the reply's own end passes the bottom edge, and never moves back when it shrinks", () => {
      const { container, rerender, geo, tail, restore } = setup();
      try {
        geo.indicatorTop = 1300; // reply ends 50px below the edge
        stubMetrics(container, 1352, 300);
        rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} turnActive />);
        expect(container.scrollTop).toBe(1000);
        stubMetrics(container, 1300, 300); // indicator removed
        rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} />);
        expect(container.scrollTop).toBe(1000);
        expect(tail()).toBe("0px");
      } finally {
        restore();
      }
    });

    it("a whole block landing at once glides (no one-frame jump); a paced line eases there (smooth line scroll, M11)", () => {
      const { container, rerender, geo, restore } = setup();
      const frames: FrameRequestCallback[] = [];
      const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
      try {
        motion.reduce = false;
        geo.indicatorTop = 1270; // a paced line: the reply ends 20px below the edge
        stubMetrics(container, 1322, 300);
        rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} turnActive />);
        expect(container.scrollTop).toBe(950); // not snapped a line at once
        const e0 = performance.now();
        const eased = [container.scrollTop];
        for (let g = 1; frames.length && g < 100; g++) {
          frames.shift()!(e0 + g * 16);
          eased.push(container.scrollTop);
        }
        const steps = eased.slice(1).map((v, i) => v - eased[i]!);
        expect(Math.min(...steps)).toBeGreaterThanOrEqual(0); // never backwards
        expect(Math.max(...steps)).toBeLessThan(4); // a drift, not a line-sized snap (1 - e^(-16/130) of 20px = 2.3px)
        expect(container.scrollTop).toBe(970); // ends exactly at the reply's end
        geo.indicatorTop = 1530; // a diagram lands: 260px at once
        stubMetrics(container, 1582, 300);
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "diagram")]} pending={pending} turnActive />);
        expect(container.scrollTop).toBe(970); // not jumped
        const t0 = performance.now();
        let guard = 0;
        while (frames.length && guard++ < 100) frames.shift()!(t0 + guard * 16);
        expect(container.scrollTop).toBe(1230); // glided onto the reply's end
      } finally {
        raf.mockRestore();
        restore();
      }
    });

    it("a jump while a follow glide runs (find Shift+Enter at turn end) ends the follow: never pulled back", () => {
      const { container, rerender, geo, restore } = setup();
      const frames: FrameRequestCallback[] = [];
      const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
      try {
        motion.reduce = false;
        geo.indicatorTop = 1530; // a diagram lands: a glide starts
        stubMetrics(container, 1582, 300);
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "diagram")]} pending={pending} turnActive />);
        const t0 = performance.now();
        frames.shift()!(t0 + 16);
        frames.shift()!(t0 + 32);
        expect(container.scrollTop).toBeGreaterThan(950);
        container.scrollTop = 400; // the find bar jumps to an earlier match
        let guard = 0;
        while (frames.length && guard++ < 100) frames.shift()!(t0 + 48 + guard * 16);
        expect(container.scrollTop).toBe(400);
        // The turn ends and the reply grows a little more: still where find put it.
        geo.indicatorTop = 1600;
        stubMetrics(container, 1652, 300);
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "diagram and more")]} pending={pending} />);
        while (frames.length && guard++ < 200) frames.shift()!(t0 + 48 + guard * 16);
        expect(container.scrollTop).toBe(400);
      } finally {
        raf.mockRestore();
        restore();
      }
    });

    it("a navigation jump mid-stream (find / outline / turn keys) ends the follow before it moves the view", async () => {
      const navRef = { current: null as import("./messageNav").MessageNav | null };
      const { container, rerender, geo, restore } = setup({ navRef });
      const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function () {
        container.scrollTop = 300;
      });
      try {
        geo.indicatorTop = 1300; // following: the reply ends 50px below the edge
        stubMetrics(container, 1352, 300);
        rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} turnActive navRef={navRef} />);
        expect(container.scrollTop).toBe(1000);
        await act(async () => {
          await navRef.current!.scrollToAnchor("u:t1");
        });
        expect(container.scrollTop).toBe(300);
        geo.indicatorTop = 1400; // the reply keeps streaming
        stubMetrics(container, 1452, 300);
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "more")]} pending={pending} turnActive navRef={navRef} />);
        expect(container.scrollTop).toBe(300);
      } finally {
        into.mockRestore();
        restore();
      }
    });

    it("Jump to latest after leaving the tail mid-stream resumes the follow", () => {
      const { container, rerender, geo, restore } = setup();
      const frames: FrameRequestCallback[] = [];
      const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
      try {
        motion.reduce = false;
        geo.indicatorTop = 1530; // a diagram lands: the follow glides
        stubMetrics(container, 1582, 300);
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "diagram")]} pending={pending} turnActive />);
        frames.shift()!(performance.now());
        act(() => {
          container.dispatchEvent(new Event("wheel")); // the reader wheels up: the glide ends, the tail is left
          container.scrollTop = 400;
          fireEvent.scroll(container);
        });
        let guard = 0;
        while (frames.length && guard++ < 200) frames.shift()!(performance.now() + guard * 16);
        fireEvent.click(screen.getByRole("button", { name: "Jump to latest message" }));
        expect(container.scrollTop).toBe(1230); // the reply's end (1530) at the bottom edge
        motion.reduce = true;
        geo.indicatorTop = 1700; // the reply keeps growing: followed again
        stubMetrics(container, 1752, 300);
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "diagram"), toolUseEvent("tool-1", "t1")]} pending={pending} turnActive />);
        expect(container.scrollTop).toBe(1400);
        expect(screen.queryByRole("button", { name: "Jump to latest message" })).toBeNull();
      } finally {
        raf.mockRestore();
        restore();
      }
    });

    it("a content shrink at turn end (the browser clamps) neither steps back nor re-aims the anchor", () => {
      const { container, rerender, geo, tail, restore } = setup();
      // A real scroller: its height includes the tail, and scrollTop is clamped to it on every read.
      let content = 1268; // the reply fits; the working indicator ends at 1268
      let st = container.scrollTop;
      const max = () => content + parseFloat(tail() || "0") - 300;
      Object.defineProperty(container, "scrollHeight", { configurable: true, get: () => content + parseFloat(tail() || "0") });
      Object.defineProperty(container, "scrollTop", {
        configurable: true,
        get: () => (st = Math.max(0, Math.min(st, max()))),
        set: (v: number) => {
          st = Math.max(0, Math.min(v, max()));
        },
      });
      try {
        geo.indicatorTop = 1238;
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "short")]} pending={pending} turnActive />);
        expect(container.scrollTop).toBe(950); // the bubble at 50%
        content = 1250; // the turn ends: the indicator goes, 18px shorter; the browser clamps scrollTop to 932
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "short")]} pending={pending} />);
        expect(container.scrollTop).toBe(950); // restored before paint: no backwards step
        expect(tail()).toBe("0px"); // 950 + 300 - 1250
        fireEvent.scroll(container); // the event arrives later: ours
        content = 1240; // a later 10px shrink (a fence swap): the clamp's scroll event arrives first
        act(() => fireEvent.scroll(container));
        expect(container.scrollTop).toBe(940); // clamped, not yet restored
        // ...and is not taken as the reader's move: the next write restores the anchor, it was never re-aimed.
        content = 1268;
        rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "short.")]} pending={pending} turnActive />);
        expect(container.scrollTop).toBe(950);
      } finally {
        restore();
      }
    });

    it("a reader who scrolled up is not pulled back by the anchor", () => {
      const { container, rerender, geo, restore } = setup();
      try {
        container.scrollTop = 200; // far from the bottom
        fireEvent.scroll(container);
        geo.indicatorTop = 1300;
        stubMetrics(container, 1352, 300);
        rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} turnActive />);
        expect(container.scrollTop).toBe(200);
      } finally {
        restore();
      }
    });
  });

  // a width change reflows the text, so a send anchor computed in the old geometry would leave the tail
  // sized for a target far past the new content (a blank view). Geometry here is width-driven: phone (390) rows are
  // tall, desktop (1440) rows are short. Content offsets; every rect is viewport-relative (minus `scrollTop`).
  describe("a width change re-derives the send anchor from the new geometry (M11)", () => {
    const pending = [{ turnId: "p1", message: "just sent", attachments: [], queued: false }];
    type Geo = { bubbleTop: number; indicatorTop: number; rowH: number };
    function setup() {
      let roCb: (() => void) | null = null;
      const originalRO = globalThis.ResizeObserver;
      globalThis.ResizeObserver = class {
        constructor(cb: () => void) {
          roCb = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
      const reduce = vi.spyOn(window, "matchMedia").mockImplementation(
        (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
      );
      const geo: Geo = { bubbleTop: 1100, indicatorTop: 0, rowH: 500 };
      const proto = HTMLElement.prototype.getBoundingClientRect;
      const rect = (top: number, height: number) => ({ top, left: 0, width: 100, height, bottom: top + height, right: 100, x: 0, y: top, toJSON() {} }) as DOMRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        const list = this.closest(".chat-message-list");
        const st = list ? (list.parentElement as HTMLElement).scrollTop : 0;
        if (this.classList.contains("chat-pending")) return rect(geo.bubbleTop - st, 40);
        if (this.classList.contains("chat-working-indicator")) return rect(geo.indicatorTop - st, 30);
        if (list && this.parentElement === list) {
          const i = Array.from(list.children).indexOf(this);
          return rect(i * geo.rowH - st, geo.rowH);
        }
        return proto.call(this);
      });
      const r = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
      const t0 = performance.now();
      vi.spyOn(performance, "now").mockImplementation(() => t0 + 2000); // past the session-open window
      const metrics = (scrollHeight: number, clientWidth: number) => {
        Object.defineProperty(r.container, "scrollHeight", { value: scrollHeight, configurable: true });
        Object.defineProperty(r.container, "clientHeight", { value: 300, configurable: true });
        Object.defineProperty(r.container, "clientWidth", { value: clientWidth, configurable: true });
        // The box itself resized (not just a scrollbar coming or going).
        Object.defineProperty(r.container, "offsetWidth", { value: clientWidth, configurable: true });
      };
      return { ...r, geo, metrics, roCb: () => roCb, originalRO, reduce };
    }
    const tail = (c: HTMLElement) => (c.querySelector(".chat-send-tail") as HTMLElement).style.height;
    function teardown(s: ReturnType<typeof setup>) {
      globalThis.ResizeObserver = s.originalRO;
      s.reduce.mockRestore();
      vi.restoreAllMocks();
    }
    /** Phone send, then a streamed reply the view follows down to 1700. */
    function sendAndFollow(s: ReturnType<typeof setup>, width: number) {
      s.metrics(1200, width);
      act(() => s.roCb()!()); // records the width
      s.rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} />);
      expect(s.container.scrollTop).toBe(950); // bubble 1100 at half of 300
      s.geo.indicatorTop = 2000;
      s.metrics(2052, width);
      s.rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} turnActive />);
      expect(s.container.scrollTop).toBe(1700);
    }

    it("phone -> desktop mid-stream: the view stays on the reply's end, the tail shrinks to it", () => {
      const s = setup();
      try {
        sendAndFollow(s, 390);
        // Wider: everything reflows shorter. The old target (1700) is past the new content (952).
        Object.assign(s.geo, { bubbleTop: 600, indicatorTop: 900, rowH: 200 });
        s.metrics(952, 1440);
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(600); // the reply's end (900) at the bottom edge
        expect(tail(s.container)).toBe("0px");
        // The stream continues and the follow still tracks it.
        s.geo.indicatorTop = 1000;
        s.metrics(1052, 1440);
        s.rerender(<MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "more")]} pending={pending} turnActive />);
        expect(s.container.scrollTop).toBe(700);
      } finally {
        teardown(s);
      }
    });

    it("phone -> desktop after the turn: the anchor is re-derived, never a tail of blank space", () => {
      const s = setup();
      try {
        sendAndFollow(s, 390);
        s.metrics(2000, 390); // the turn ends: the indicator goes
        s.rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} />);
        expect(s.container.scrollTop).toBe(1700);
        Object.assign(s.geo, { bubbleTop: 600, rowH: 200 });
        s.metrics(900, 1440);
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(600); // content end 900 at the bottom edge
        expect(tail(s.container)).toBe("0px");
      } finally {
        teardown(s);
      }
    });

    it("phone -> desktop with a short reply keeps the bubble at the anchor line", () => {
      const s = setup();
      try {
        s.metrics(1200, 390);
        act(() => s.roCb()!());
        s.rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} />);
        expect(s.container.scrollTop).toBe(950);
        Object.assign(s.geo, { bubbleTop: 500, rowH: 200 });
        s.metrics(560, 1440);
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(350); // bubble 500 at half of 300
        expect(tail(s.container)).toBe("90px"); // 350 + 300 - 560: just enough to reach it
      } finally {
        teardown(s);
      }
    });

    it("desktop -> narrow mid-stream: the view follows the reply's new, lower end", () => {
      const s = setup();
      try {
        sendAndFollow(s, 1440);
        Object.assign(s.geo, { bubbleTop: 1800, indicatorTop: 3000, rowH: 800 });
        s.metrics(3052, 390);
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(2700);
        expect(tail(s.container)).toBe("0px");
      } finally {
        teardown(s);
      }
    });

    it("a reader not at the tail keeps the row they were reading; the stale anchor and its tail go", () => {
      const s = setup();
      try {
        sendAndFollow(s, 390);
        s.container.scrollTop = 700; // the first row in view is the sent bubble (1100): 400px down the viewport
        fireEvent.scroll(s.container);
        Object.assign(s.geo, { bubbleTop: 600, indicatorTop: 900, rowH: 200 });
        s.metrics(952, 1440);
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(200); // the bubble now at 600: still 400px down the viewport
        expect(tail(s.container)).toBe("0px");
      } finally {
        teardown(s);
      }
    });

    it("left the tail, changed width, came back: a block landing after that is followed", () => {
      const s = setup();
      try {
        sendAndFollow(s, 390);
        s.container.scrollTop = 700; // the reader leaves the tail mid-stream
        fireEvent.scroll(s.container);
        Object.assign(s.geo, { bubbleTop: 600, indicatorTop: 900, rowH: 200 });
        s.metrics(952, 1440);
        act(() => s.roCb()!()); // the width change drops the unfollowed anchor
        s.container.scrollTop = 652; // back at the bottom
        fireEvent.scroll(s.container);
        s.geo.indicatorTop = 1412;
        s.metrics(1464, 1440); // a diagram lands (+512): no render, no scroll event
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(1164); // followed onto the new end, 1464 - 300 (reduced motion: at once)
      } finally {
        teardown(s);
      }
    });

    it("a block landing with a followed anchor, seen only by the observer, is followed too", () => {
      const s = setup();
      try {
        sendAndFollow(s, 390);
        s.geo.indicatorTop = 2512;
        s.metrics(2564, 390);
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(2212); // the reply's end (2512) at the bottom edge
      } finally {
        teardown(s);
      }
    });

    it("inside a tall reply the reader keeps the paragraph at the top edge, the same fraction of it cut off", () => {
      const s = setup();
      // The reply (row 1) holds three paragraphs at `para.top + i * para.h`; a reply is one row, so only its blocks
      // keep the place exactly.
      const para = { top: 1100, h: 300 };
      const outer = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
      vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
        const row = this.closest(".chat-vrow");
        const list = this.closest(".chat-message-list");
        if (this.tagName === "P" && row && list && Array.from(list.children).indexOf(row) === 1) {
          const i = Array.from(row.querySelectorAll("p")).indexOf(this as HTMLParagraphElement);
          const top = para.top + i * para.h - (list.parentElement as HTMLElement).scrollTop;
          return { top, left: 0, width: 100, height: para.h, bottom: top + para.h, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
        }
        return outer.call(this);
      });
      try {
        const events = [userEvent("t1", "hi"), textEvent("x1", "t1", "one\n\ntwo\n\nthree")];
        s.metrics(3000, 390);
        s.geo.rowH = 1000;
        act(() => s.roCb()!());
        s.rerender(<MessageList events={events} pending={[]} />);
        expect(s.container.querySelectorAll(".chat-vrow")[1]!.querySelectorAll("p")).toHaveLength(3);
        s.container.scrollTop = 1500; // paragraph two (1400..1700): its top 100 of 300 px above the edge
        fireEvent.scroll(s.container);
        Object.assign(para, { top: 440, h: 150 }); // wider: paragraph two at 590, 150 tall (blocks reflow unevenly)
        s.geo.rowH = 400;
        s.metrics(1200, 1440);
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(640); // 590 + 150 * (100 / 300); the row alone would give 600
      } finally {
        teardown(s);
      }
    });

    // a nav jump (Alt+Up) that does not move the view still ends the follow; the reply then grows below a
    // held view with no scroll event. Near-bottom was captured at the jump and never refreshed: no jump button.
    it("a nav jump that does not move the view: once the reply grows away, the jump button shows", async () => {
      const s = setup();
      const navRef = { current: null as import("./messageNav").MessageNav | null };
      const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {}); // already in view
      try {
        s.metrics(1200, 390);
        act(() => s.roCb()!());
        s.rerender(<MessageList events={[userEvent("t1", "hi")]} pending={pending} navRef={navRef} turnActive />);
        expect(s.container.scrollTop).toBe(950);
        await act(async () => {
          await navRef.current!.scrollToAnchor("u:t1");
        });
        expect(s.container.scrollTop).toBe(950); // a no-op jump
        expect(screen.queryByRole("button", { name: "Jump to latest message" })).toBeNull(); // still near the end
        // The reply grows 1,600px below; nothing scrolls.
        s.geo.indicatorTop = 2600;
        s.metrics(2652 + 1000, 390);
        s.rerender(
          <MessageList events={[userEvent("t1", "hi"), textEvent("x1", "t1", "long")]} pending={pending} navRef={navRef} turnActive />,
        );
        act(() => s.roCb()!());
        expect(s.container.scrollTop).toBe(950); // the follow ended: the view stays
        expect(screen.getByRole("button", { name: "Jump to latest message" })).toBeTruthy();
      } finally {
        into.mockRestore();
        teardown(s);
      }
    });

    // going narrow -> wide deep in a long reply, the page shrinks (8.5k -> 3.5k) and the browser clamps the
    // old scrollTop to the new end and fires `scroll` BEFORE the ResizeObserver runs. That event is not the reader: the
    // place is re-derived from the held block, at every depth, both ways and on round trips.
    it("a width change at any depth keeps the held paragraph despite the browser's clamp (both ways, round trips)", () => {
      const s = setup();
      const N = 14;
      const para = { top: 1100, h: 600 };
      const outer = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
      vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
        const row = this.closest(".chat-vrow");
        const list = this.closest(".chat-message-list");
        if (this.tagName === "P" && row && list && Array.from(list.children).indexOf(row) === 1) {
          const i = Array.from(row.querySelectorAll("p")).indexOf(this as HTMLParagraphElement);
          const top = para.top + i * para.h - (list.parentElement as HTMLElement).scrollTop;
          return { top, left: 0, width: 100, height: para.h, bottom: top + para.h, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
        }
        if (list && this.parentElement === list && Array.from(list.children).indexOf(this) === 1) {
          // The reply row spans all its paragraphs.
          const top = para.top - (list.parentElement as HTMLElement).scrollTop;
          const height = N * para.h;
          return { top, left: 0, width: 100, height, bottom: top + height, right: 100, x: 0, y: top, toJSON() {} } as DOMRect;
        }
        return outer.call(this);
      });
      const narrow = { top: 1100, h: 600, rowH: 1100 };
      const wide = { top: 440, h: 240, rowH: 440 };
      const heightOf = (g: typeof narrow) => g.top + N * g.h + 50;
      const apply = (g: typeof narrow, width: number) => {
        Object.assign(para, { top: g.top, h: g.h });
        s.geo.rowH = g.rowH;
        s.metrics(heightOf(g), width);
      };
      /** Change width like a browser: reflow, clamp + scroll event, then the observer. */
      const resize = (g: typeof narrow, width: number) => {
        apply(g, width);
        const max = heightOf(g) - 300;
        if (s.container.scrollTop > max) {
          s.container.scrollTop = max;
          fireEvent.scroll(s.container);
        }
        act(() => s.roCb()!());
      };
      const expected = (from: typeof narrow, to: typeof narrow, st: number) => {
        const k = Math.floor((st - from.top) / from.h);
        const cut = st - (from.top + k * from.h);
        return Math.round(to.top + k * to.h + (cut * to.h) / from.h);
      };
      try {
        const events = [userEvent("t1", "hi"), textEvent("x1", "t1", Array.from({ length: N }, (_, i) => `para ${i}`).join("\n\n"))];
        apply(narrow, 390);
        act(() => s.roCb()!());
        s.rerender(<MessageList events={events} pending={[]} />);
        expect(s.container.querySelectorAll(".chat-vrow")[1]!.querySelectorAll("p")).toHaveLength(N);
        for (const depth of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
          // narrow -> wide
          apply(narrow, 390);
          act(() => s.roCb()!());
          const st = Math.round(narrow.top + depth * N * narrow.h) + 37;
          s.container.scrollTop = st;
          fireEvent.scroll(s.container);
          resize(wide, 1440);
          const onWide = expected(narrow, wide, st);
          expect([depth, s.container.scrollTop]).toEqual([depth, onWide]);
          // ...and back (wide -> narrow): the same paragraph, the same fraction cut
          resize(narrow, 390);
          expect([depth, Math.abs(s.container.scrollTop - expected(wide, narrow, onWide)) <= 1]).toEqual([depth, true]);
          expect(Math.abs(s.container.scrollTop - st)).toBeLessThanOrEqual(3);
        }
      } finally {
        teardown(s);
      }
    });
  });

  it("2.T4 — jump-to-bottom button: absent when atBottom, appears + works when scrolled away, unmounts once back at bottom", () => {
    const { container } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
    expect(screen.queryByRole("button", { name: "Jump to latest message" })).toBeNull();

    stubMetrics(container, 1000, 300);
    // 100, not 0: the mount's own pin wrote 0 here (jsdom has no layout), and a position we wrote is never "the
    // reader left". distance = 600 → far from bottom.
    container.scrollTop = 100;
    fireEvent.scroll(container);
    const button = screen.getByRole("button", { name: "Jump to latest message" });
    expect(button).toBeTruthy();

    fireEvent.click(button);
    expect(container.scrollTop).toBe(1000);
    // The click handler sets `atBottom` directly (so the button hides
    // immediately without waiting on a real scroll event) — but the same
    // conclusion must also hold via the actual scroll-listener PATH the plan
    // describes, not just the click shortcut. jsdom doesn't fire `scroll`
    // automatically for a programmatic `scrollTop` assignment, so dispatch it
    // explicitly: at scrollTop=1000 (what the click just set) against the
    // same scrollHeight/clientHeight, distance is negative (< 80) — the
    // listener's own "near bottom" computation must independently agree.
    fireEvent.scroll(container);
    expect(screen.queryByRole("button", { name: "Jump to latest message" })).toBeNull();
  });

  it("notifies onAtBottomChange on the scroll path and on the jump-to-bottom click", () => {
    const onAtBottomChange = vi.fn();
    const { container } = render(
      <MessageList events={[userEvent("t1", "hi")]} pending={[]} onAtBottomChange={onAtBottomChange} />,
    );
    // No scroll yet → no notification; the parent's own default (true) holds.
    expect(onAtBottomChange).not.toHaveBeenCalled();

    stubMetrics(container, 1000, 300);
    container.scrollTop = 100; // distance = 600 → scrolled away (not 0: the mount's own pin wrote 0)
    fireEvent.scroll(container);
    expect(onAtBottomChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(screen.getByRole("button", { name: "Jump to latest message" }));
    expect(onAtBottomChange).toHaveBeenLastCalledWith(true);

    // Already at the bottom: the listener's own near-bottom computation
    // (scrollTop = 1000) agrees, so this scroll is NOT a transition and must
    // not re-notify — the callback fires on change only.
    onAtBottomChange.mockClear();
    fireEvent.scroll(container);
    expect(onAtBottomChange).not.toHaveBeenCalled();
  });
});

describe("MessageList auto load-earlier on scroll near top (infinite scroll upward)", () => {
  // Same container idiom as the scroll tests above: RTL's mount div IS
  // `listRef.current.parentElement`, so stubbing scrollHeight/clientHeight on
  // it and driving `fireEvent.scroll` exercises the real listener path.
  function stubMetrics(container: HTMLElement, scrollHeight: number, clientHeight: number) {
    Object.defineProperty(container, "scrollHeight", { value: scrollHeight, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: clientHeight, configurable: true });
  }

  it("triggers onLoadEarlier when scrolled within the near-top threshold", () => {
    const onLoadEarlier = vi.fn();
    const { container } = render(
      <MessageList events={[userEvent("t1", "hi")]} pending={[]} hasMore onLoadEarlier={onLoadEarlier} />,
    );
    stubMetrics(container, 1000, 300);
    container.scrollTop = 10; // < 80px from the top
    fireEvent.scroll(container);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it("does not trigger while scrolled away from the top", () => {
    const onLoadEarlier = vi.fn();
    const { container } = render(
      <MessageList events={[userEvent("t1", "hi")]} pending={[]} hasMore onLoadEarlier={onLoadEarlier} />,
    );
    stubMetrics(container, 1000, 300);
    container.scrollTop = 500;
    fireEvent.scroll(container);
    expect(onLoadEarlier).not.toHaveBeenCalled();
  });

  it("does not trigger once hasMore is false (top of history reached)", () => {
    const onLoadEarlier = vi.fn();
    const { container } = render(
      <MessageList
        events={[userEvent("t1", "hi")]}
        pending={[]}
        hasMore={false}
        onLoadEarlier={onLoadEarlier}
      />,
    );
    stubMetrics(container, 1000, 300);
    container.scrollTop = 0;
    fireEvent.scroll(container);
    expect(onLoadEarlier).not.toHaveBeenCalled();
  });

  it("does not fire duplicate/overlapping calls: repeated scrolls before AND during the in-flight load", () => {
    const onLoadEarlier = vi.fn();
    const { container, rerender } = render(
      <MessageList events={[userEvent("t1", "hi")]} pending={[]} hasMore onLoadEarlier={onLoadEarlier} />,
    );
    stubMetrics(container, 1000, 300);
    container.scrollTop = 0;
    // Several scroll events in the frames BEFORE `loadingEarlier` has come
    // back down as a prop — the internal pending guard must absorb these.
    fireEvent.scroll(container);
    fireEvent.scroll(container);
    fireEvent.scroll(container);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    // ...and once the prop does arrive, still no second call.
    rerender(
      <MessageList
        events={[userEvent("t1", "hi")]}
        pending={[]}
        hasMore
        loadingEarlier
        onLoadEarlier={onLoadEarlier}
      />,
    );
    fireEvent.scroll(container);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it("preserves the read position when the older page is prepended (scrollTop += height delta)", () => {
    const onLoadEarlier = vi.fn();
    const props = { pending: [], hasMore: true, onLoadEarlier };
    const { container, rerender } = render(
      <MessageList events={[userEvent("t2", "recent")]} {...props} />,
    );
    stubMetrics(container, 1000, 300);
    container.scrollTop = 0;
    fireEvent.scroll(container); // triggers the load; records pre-prepend height
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);

    rerender(<MessageList events={[userEvent("t2", "recent")]} {...props} loadingEarlier />);
    // The user keeps reading while the fetch is in flight.
    container.scrollTop = 10;

    // Page lands: 600px of older history prepended, loadingEarlier back to false.
    stubMetrics(container, 1600, 300);
    rerender(
      <MessageList events={[userEvent("t1", "older"), userEvent("t2", "recent")]} {...props} />,
    );
    expect(container.scrollTop).toBe(610);
  });

  it("leaves scrollTop alone when the load settles without prepending anything", () => {
    const onLoadEarlier = vi.fn();
    const props = { pending: [], hasMore: true, onLoadEarlier };
    const { container, rerender } = render(
      <MessageList events={[userEvent("t2", "recent")]} {...props} />,
    );
    stubMetrics(container, 1000, 300);
    container.scrollTop = 0;
    fireEvent.scroll(container);
    rerender(<MessageList events={[userEvent("t2", "recent")]} {...props} loadingEarlier />);
    container.scrollTop = 12;
    rerender(<MessageList events={[userEvent("t2", "recent")]} {...props} />);
    expect(container.scrollTop).toBe(12);
  });

  it("keeps a manual 'Load earlier messages' fallback that also routes through the guarded trigger", async () => {
    const onLoadEarlier = vi.fn();
    render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} hasMore onLoadEarlier={onLoadEarlier} />);
    const button = screen.getByRole("button", { name: "Load earlier messages" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    // ...and the dedupe is genuinely IN-FLIGHT-scoped, not a permanent wedge:
    // once the (here: instantly-settling, never-"loading") call settles, the
    // trigger is armed again.
    await act(async () => {});
    fireEvent.click(button);
    expect(onLoadEarlier).toHaveBeenCalledTimes(2);
  });

  it("does not wedge when the load settles without ever rendering loadingEarlier=true", async () => {
    // Reachable for real: `useChat.loadEarlier` early-returns before
    // `setLoadingEarlier(true)` when there's no cursor, a transport can
    // resolve fast enough that true→false coalesces into one `false` render,
    // and a throw before the flag flips does the same. Any of those used to
    // leave the prepend-pending flag set forever, killing pagination AND the
    // primary auto-scroll effect for the rest of the session.
    const onLoadEarlier = vi.fn(() => Promise.resolve());
    const { container } = render(
      <MessageList events={[userEvent("t1", "hi")]} pending={[]} hasMore onLoadEarlier={onLoadEarlier} />,
    );
    stubMetrics(container, 1000, 300);
    container.scrollTop = 0;
    fireEvent.scroll(container);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    await act(async () => {});
    container.scrollTop = 0; // user is still up at the top of the loaded window
    fireEvent.scroll(container);
    expect(onLoadEarlier).toHaveBeenCalledTimes(2);
  });

  it("still releases the pending prepend when the triggered load REJECTS", async () => {
    const onLoadEarlier = vi.fn(() => Promise.reject(new Error("boom")));
    const { container } = render(
      <MessageList events={[userEvent("t1", "hi")]} pending={[]} hasMore onLoadEarlier={onLoadEarlier} />,
    );
    stubMetrics(container, 1000, 300);
    container.scrollTop = 0;
    fireEvent.scroll(container);
    await act(async () => {});
    container.scrollTop = 0; // user is still up at the top of the loaded window
    fireEvent.scroll(container);
    expect(onLoadEarlier).toHaveBeenCalledTimes(2);
  });
});

type ToolItem = { type: "tool"; id: string; toolName: string; children?: ToolItem[] };

describe("groupEvents — native Task sub-thread (Phase 6, Decision 4)", () => {
  it("6.T1 — events between a Task's start and its completed result nest under it", () => {
    const items = groupEvents([
      toolUseEvent("task1", "t1", "1", "Task"),
      toolUseEvent("child1", "t1", "2", "Bash"),
      toolResultEvent("child1-r", "child1", "t1", "completed", "3"),
      toolUseEvent("child2", "t1", "4", "Read"),
      toolResultEvent("child2-r", "child2", "t1", "completed", "5"),
      toolResultEvent("task1-r", "task1", "t1", "completed", "6"),
    ]);
    const tools = items.filter((i) => i.type === "tool") as unknown as ToolItem[];
    // Only the Task itself is a top-level tool item — its two children are
    // NOT siblings in the flat list.
    expect(tools).toHaveLength(1);
    const task = tools[0]!;
    expect(task.toolName).toBe("Task");
    expect(task.children).toHaveLength(2);
    expect(task.children![0]!.toolName).toBe("Bash");
    expect(task.children![1]!.toolName).toBe("Read");
  });

  it("6.T2 — an unterminated Task closes at the end of its turnId and does not swallow later turns", () => {
    const items = groupEvents([
      toolUseEvent("task1", "t1", "1", "Task"),
      toolUseEvent("child1", "t1", "2", "Bash"),
      // No completed result for the Task — turn t1 just ends.
      toolUseEvent("later1", "t2", "3", "Read"),
    ]);
    const tools = items.filter((i) => i.type === "tool") as unknown as ToolItem[];
    // Task + its one child nested, and the later turn's tool is its OWN
    // top-level sibling — never swallowed into the unterminated Task.
    expect(tools).toHaveLength(2);
    const task = tools.find((t) => t.toolName === "Task")!;
    expect(task.children).toHaveLength(1);
    const later = tools.find((t) => t.toolName === "Read")!;
    expect(later.children ?? []).toHaveLength(0);
  });

  it("6.T3 — a second Task opening while one is open closes the first and stops nesting", () => {
    const items = groupEvents([
      toolUseEvent("task1", "t1", "1", "Task"),
      toolUseEvent("child1", "t1", "2", "Bash"),
      toolUseEvent("task2", "t1", "3", "Task"),
      toolUseEvent("child2", "t1", "4", "Read"),
    ]);
    const tools = items.filter((i) => i.type === "tool") as unknown as ToolItem[];
    // Both Tasks are top-level siblings — task2 does NOT nest inside task1.
    expect(tools).toHaveLength(2);
    const [task1, task2] = tools;
    expect(task1!.toolName).toBe("Task");
    expect(task1!.children).toHaveLength(1);
    expect(task1!.children![0]!.toolName).toBe("Bash");
    expect(task2!.toolName).toBe("Task");
    // child2 nests under the SECOND (now-open) Task, not task1.
    expect(task2!.children).toHaveLength(1);
    expect(task2!.children![0]!.toolName).toBe("Read");
  });

  it("6.T4 — a transcript with no Task events groups exactly as before (regression)", () => {
    const items = groupEvents([
      toolUseEvent("t1", "t1", "1", "Bash"),
      toolResultEvent("t1-r", "t1", "t1", "completed", "2"),
      toolUseEvent("t2", "t1", "3", "Read"),
    ]);
    const tools = items.filter((i) => i.type === "tool") as unknown as ToolItem[];
    expect(tools).toHaveLength(2);
    expect(tools[0]!.children ?? []).toHaveLength(0);
    expect(tools[1]!.children ?? []).toHaveLength(0);
  });
});

describe("m10 — MessageList threads `commands` through to the fork editor's QueuedTurnEditor mount", () => {
  it("the skill row renders once the fork editor for an answered turn is opened", () => {
    const api = createMockApi();
    render(
      <MessageList
        events={[userEvent("t1", "{/code-review high}and open a PR")]}
        pending={[]}
        api={api}
        sessionId="s1"
        onForkTurn={vi.fn()}
        commands={[{ name: "code-review", description: "Review the diff", argumentHint: "[severity]" }]}
      />,
    );
    fireEvent.click(screen.getByLabelText("Edit message (fork)"));
    // Only renders if `commands` actually reached the mounted QueuedTurnEditor
    // — nothing previously verified this crosses the MessageList -> fork
    // QueuedTurnEditor boundary, only that QueuedTurnEditor works correctly
    // in isolation (the plan's 5.T7 tested QueuedTurnEditor alone).
    expect(screen.getByLabelText("Arguments for code-review")).toBeTruthy();
  });
});

describe("groupEvents message_generated (4.T1 / 4.T2)", () => {
  it("4.T1 — notification pill (empty text) composes 'subagent <name> is now waiting for your reply'", () => {
    const items = groupEvents([
      userEvent("t1", "do something"),
      {
        id: "sg1",
        sessionId: "s1",
        ts: "",
        provider: "claude",
        kind: "message_generated",
        // FIX-B: notification pills use empty text; frontend composes readable copy
        text: "",
        subagentId: "abc",
        subagentName: "subagent-abc",
        subagentState: "waiting_for_human",
      },
    ]);
    const sysEvents = items.filter((i) => i.type === "system_event");
    expect(sysEvents).toHaveLength(1);
    // Notification pills show "paused — waiting for you"
    expect((sysEvents[0] as { text: string }).text).toBe("paused — waiting for you");
  });

  it("4.T1b — FIX-B: annotation pill (non-empty text) renders ev.text directly, not composed copy", () => {
    // Annotation pills (dismiss, abort, cap warning) carry their own text
    const dismissItems = groupEvents([
      {
        id: "sg2",
        sessionId: "s1",
        ts: "",
        provider: "claude",
        kind: "message_generated",
        text: "wake-up for subagent-abc dismissed",
        subagentId: "abc",
        subagentName: "subagent-abc",
        subagentState: "waiting_for_human",
      },
    ]);
    const sysEvents = dismissItems.filter((i) => i.type === "system_event");
    expect(sysEvents).toHaveLength(1);
    // Annotation pill renders ev.text directly, NOT the composed "is now waiting" copy
    expect((sysEvents[0] as { text: string }).text).toBe("wake-up for subagent-abc dismissed");

    // Abort annotation
    const abortItems = groupEvents([
      {
        id: "sg3",
        sessionId: "s1",
        ts: "",
        provider: "claude",
        kind: "message_generated",
        text: "wake-up dropped; subagent-abc is still waiting",
        subagentId: "",
        subagentName: "subagent-abc",
        subagentState: "waiting_for_human",
      },
    ]);
    const abortSysEvents = abortItems.filter((i) => i.type === "system_event");
    expect(abortSysEvents).toHaveLength(1);
    expect((abortSysEvents[0] as { text: string }).text).toBe("wake-up dropped; subagent-abc is still waiting");
  });

  it("4.T2 — message_generated renders a .chat-system-event element in the MessageList", () => {
    const events: NormalizedEvent[] = [
      userEvent("t1", "do something"),
      {
        id: "sg1",
        sessionId: "s1",
        ts: "",
        provider: "claude",
        kind: "message_generated",
        // FIX-B: notification pills use empty text; frontend composes readable copy
        text: "",
        subagentId: "abc",
        subagentName: "subagent-abc",
        subagentState: "waiting_for_human",
      },
    ];
    const { container } = render(<MessageList events={events} pending={[]} />);
    const el = container.querySelector(".chat-system-event");
    expect(el).toBeTruthy();
    // chip (subagentName) + text: "subagent-abc" + "paused — waiting for you"
    expect(el!.textContent).toContain("paused — waiting for you");
    expect(el!.textContent).toContain("subagent-abc");
  });

  it("V3a — silent user event: no human bubble rendered", () => {
    const events: NormalizedEvent[] = [
      { id: "u1", sessionId: "s1", ts: "", provider: "claude", kind: "user", text: "hi" },
      { id: "sn1", sessionId: "s1", ts: "", provider: "claude", kind: "user", text: "notice text", silent: true, turnId: "t-notice" },
    ];
    const items = groupEvents(events);
    // Only 1 user item — the silent one is excluded
    const userItems = items.filter((i) => i.type === "user");
    expect(userItems).toHaveLength(1);
    expect((userItems[0] as { text: string }).text).toBe("hi");
  });
});

describe("MessageList repo-image prop forwarding (2.T2)", () => {
  it("forwards api/worktreeId/scope so markdown images resolve via getFileBlob", async () => {
    const getFileBlob = vi.fn().mockResolvedValue(new Blob(["x"], { type: "image/png" }));
    const api = { getFileBlob } as never;
    const events = [textEvent("a1", "t1", "![logo](./assets/logo.png)")];
    const { container } = render(
      <MessageList events={events} pending={[]} api={api} worktreeId="wt-1" scope="worktree" />,
    );
    await waitFor(() => expect(container.querySelector("img.markdown-img")).toBeTruthy());
    expect(getFileBlob).toHaveBeenCalledWith("wt-1", "assets/logo.png", "worktree");
  });

  it("does not resolve repo images without context props", () => {
    const getFileBlob = vi.fn();
    const events = [textEvent("a1", "t1", "![logo](./assets/logo.png)")];
    const { container } = render(<MessageList events={events} pending={[]} />);
    expect(getFileBlob).not.toHaveBeenCalled();
    expect(container.querySelector("img.markdown-img")).toBeNull();
  });
});

// ── Phase 2 — virtual list (2.T1/2.T8/2.T10) ────────────────────────────────
// jsdom has no layout, so the virtualizer needs stubbed scroller geometry to
// compute a real viewport. The scroller is `listRef.current.parentElement`,
// which is the mount div RTL renders into.
function stubScroller(container: HTMLElement, viewportHeight = 500, scrollHeight = 200000) {
  container.getBoundingClientRect = () =>
    ({ top: 0, left: 0, right: 800, bottom: viewportHeight, width: 800, height: viewportHeight, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  Object.defineProperty(container, "clientHeight", { value: viewportHeight, configurable: true });
  Object.defineProperty(container, "offsetHeight", { value: viewportHeight, configurable: true });
  Object.defineProperty(container, "offsetTop", { value: 0, configurable: true });
  // jsdom doesn't lay out the virtualized sizer, so scrollHeight would be 0 —
  // that clamps the virtualizer's scroll offset math to 0. Give it a plausible
  // total so `getOffsetForIndex` returns real starts.
  Object.defineProperty(container, "scrollHeight", { value: scrollHeight, configurable: true });
}

/** Just over VIRTUALIZE_MIN_ITEMS (100): enough to exercise windowing without a huge jsdom render. */
const VIRT_SMALL = 130;
const VIRT_PAGE = 110;

function bulkAssistantEvents(count: number, startIndex = 0): NormalizedEvent[] {
  const events: NormalizedEvent[] = [];
  for (let i = startIndex; i < startIndex + count; i++) {
    events.push({ id: `a${i}`, sessionId: "s1", ts: "", provider: "claude", kind: "text", role: "assistant", text: `reply ${i}`, turnId: `t${i}` });
  }
  return events;
}

describe("MessageList virtual list (Phase 2)", () => {
  it("2.T1 — with 5,000 events, mounted .chat-vrow rows stay < 60 (windowed)", async () => {
    const mountDiv = document.createElement("div");
    document.body.appendChild(mountDiv);
    stubScroller(mountDiv);
    try {
      const { container } = render(<MessageList events={bulkAssistantEvents(5000)} pending={[]} />, {
        container: mountDiv,
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      const rows = container.querySelectorAll(".chat-vrow");
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThan(60);
      // Above threshold → the sizer drives the virtual layout.
      expect(container.querySelector(".chat-vrow-sizer")).toBeTruthy();
    } finally {
      document.body.removeChild(mountDiv);
    }
  });

  it("2.T10 — below VIRTUALIZE_MIN_ITEMS every row renders (no windowing)", () => {
    const { container } = render(<MessageList events={bulkAssistantEvents(10)} pending={[]} />);
    const rows = container.querySelectorAll(".chat-vrow");
    expect(rows.length).toBe(10);
    expect(container.querySelector(".chat-vrow-sizer")).toBeNull();
  });

  it("2.T8 — a hidden (unclosed/empty) thinking item produces no row; live is computed on the filtered list", () => {
    // A still-open thinking group while the turn is active renders nothing.
    const live: NormalizedEvent[] = [
      userEvent("t1", "do the thing"),
      thinkingEvent("th1", "t1", "reasoning", "2024-01-01T00:00:00.000Z"),
    ];
    const { container } = render(<MessageList events={live} pending={[]} turnActive />);
    // No empty row for the hidden thinking group.
    expect(container.querySelector(".chat-thinking")).toBeNull();
    // The list has exactly ONE row (the user bubble) — the hidden thinking
    // group produced no `.chat-vrow`.
    expect(container.querySelectorAll(".chat-vrow")).toHaveLength(1);
  });

  it("2.T7-pre — mount with 500 events: the last item's row is in the DOM after the first commit (no blank frame)", async () => {
    const mountDiv = document.createElement("div");
    document.body.appendChild(mountDiv);
    stubScroller(mountDiv);
    try {
      const events = bulkAssistantEvents(500);
      const { container } = render(<MessageList events={events} pending={[]} />, { container: mountDiv });
      // initialOffset opens at the bottom, so the trailing row is mounted on
      // the very first commit (before any scroll/measure settle).
      const lastText = `reply 499`;
      expect(container.textContent).toContain(lastText);
      const rows = container.querySelectorAll(".chat-vrow");
      expect(rows.length).toBeLessThan(60);
      expect(rows.length).toBeGreaterThan(0);
    } finally {
      document.body.removeChild(mountDiv);
    }
  });

  it("2.T2 — bottom pin: append while at bottom pins; scrolled up keeps position and shows the jump button", () => {
    const mountDiv = document.createElement("div");
    document.body.appendChild(mountDiv);
    Object.defineProperty(mountDiv, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(mountDiv, "clientHeight", { value: 300, configurable: true });
    try {
      const { rerender } = render(<MessageList events={[userEvent("t1", "a")]} pending={[]} />, {
        container: mountDiv,
      });
      // Fresh mount: atBottom defaults true → primary effect pins to the bottom.
      expect(mountDiv.scrollTop).toBe(1000);
      // Append while still at bottom → re-pinned to the new max.
      Object.defineProperty(mountDiv, "scrollHeight", { value: 1400, configurable: true });
      rerender(<MessageList events={[userEvent("t1", "a"), userEvent("t2", "b")]} pending={[]} />);
      expect(mountDiv.scrollTop).toBe(1400);
      // Scroll away → jump button appears.
      mountDiv.scrollTop = 0;
      fireEvent.scroll(mountDiv);
      expect(screen.getByRole("button", { name: "Jump to latest message" })).toBeTruthy();
      // Append while scrolled up → scrollTop unchanged.
      mountDiv.scrollTop = 123;
      Object.defineProperty(mountDiv, "scrollHeight", { value: 1800, configurable: true });
      rerender(
        <MessageList events={[userEvent("t1", "a"), userEvent("t2", "b"), userEvent("t3", "c")]} pending={[]} />,
      );
      expect(mountDiv.scrollTop).toBe(123);
    } finally {
      document.body.removeChild(mountDiv);
    }
  });

  it("2.T5 — prepend + same-batch append keeps the read position (key anchor shifts the view, not a no-op)", async () => {
    let resolveLoad: (() => void) | undefined;
    const onLoadEarlier = vi.fn(() => new Promise<void>((res) => { resolveLoad = res; }));
    const mountDiv = document.createElement("div");
    document.body.appendChild(mountDiv);
    stubScroller(mountDiv);
    try {
      // A large list so the key-anchor path (not the height-delta fallback) is
      // what restores the read position.
      const before = bulkAssistantEvents(VIRT_SMALL);
      const { rerender } = render(
        <MessageList events={before} pending={[]} hasMore onLoadEarlier={onLoadEarlier} />,
        { container: mountDiv },
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      // Scroll up near the top and trigger a load-earlier. The scroll listener
      // captures the key anchor from the virtualizer's visible items (the load
      // stays pending until we resolve it).
      mountDiv.scrollTop = 20;
      fireEvent.scroll(mountDiv);
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      // The fetch renders as in-flight → sawLoading set, pre-prepend height captured.
      rerender(<MessageList events={before} pending={[]} hasMore loadingEarlier onLoadEarlier={onLoadEarlier} />);

      // Prepend a page AND append a new event in the same commit, then release.
      // (Unique id ranges so the key-anchor resolves the ORIGINAL a1, which
      // shifts from index 1 to index 600 after the prepend.)
      const after = [...bulkAssistantEvents(VIRT_PAGE, 5000), ...before, ...bulkAssistantEvents(1, 9000)];
      const scrollTopBefore = mountDiv.scrollTop;
      rerender(
        <MessageList events={after} pending={[]} hasMore loadingEarlier={false} onLoadEarlier={onLoadEarlier} />,
      );
      resolveLoad?.();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      // The key anchor applied: scrollTop moved DOWN by ~the prepended page so
      // the previously-visible content stays on screen — it must NOT stay at the
      // old (pre-prepend) position (20) nor reset to the very top.
      expect(mountDiv.scrollTop).toBeGreaterThan(scrollTopBefore + 1000);
      // And it must not have overshot past the new max.
      expect(mountDiv.scrollTop).toBeLessThan(100000);
    } finally {
      document.body.removeChild(mountDiv);
    }
  });

  it("2.T4 — a fork editor opened on a turn stays mounted (rangeExtractor pins it) after scrolling away", async () => {
    const mountDiv = document.createElement("div");
    document.body.appendChild(mountDiv);
    stubScroller(mountDiv);
    try {
      // A forkable answered user turn as the LAST item — mounted when the list
      // opens at the bottom (initialOffset), so its edit button is clickable.
      const events: NormalizedEvent[] = [
        ...bulkAssistantEvents(VIRT_SMALL - 1, 1000),
        { id: "u-fork", sessionId: "s1", ts: "", provider: "claude", kind: "user", text: "edit me", turnId: "tfork" },
      ];
      const { container } = render(
        <MessageList
          events={events}
          pending={[]}
          api={createMockApi()}
          sessionId="s1"
          onForkTurn={vi.fn()}
        />,
        { container: mountDiv },
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      fireEvent.click(screen.getByLabelText("Edit message (fork)"));
      expect(container.querySelector(".chat-msg--forking")).toBeTruthy();

      // Scroll to the very top — the fork-edited row (near the bottom) would
      // normally unmount, but `rangeExtractor` pins the fork-editing index so it
      // stays mounted with its draft.
      mountDiv.scrollTop = 0;
      fireEvent.scroll(mountDiv);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(container.querySelector(".chat-msg--forking")).toBeTruthy();
    } finally {
      document.body.removeChild(mountDiv);
    }
  });
});


describe("groupEvents turnId-only burst (Phase 2 — out-of-band notif turn)", () => {
  it("2.T6 — status + text + tool_use under one notif turn with no user event render as status/assistant/toolRun", () => {
    const items = mergeToolRuns(
      groupEvents([
        statusEvent("n0", "Agent resumed work on its own"),
        textEvent("n1", "notif-x", "autonomous output"),
        toolUseEvent("n2", "notif-x", "", "Bash"),
      ]),
    );
    expect(items.map((i) => i.type)).toEqual(["status", "assistant", "toolRun"]);
    expect(items.some((i) => i.type === "user")).toBe(false);
    expect((items[0] as { text: string }).text).toBe("Agent resumed work on its own");
    expect((items[1] as { text: string }).text).toBe("autonomous output");
  });
});

describe("groupEvents + render — session_break card (Phase 3)", () => {
  function breakEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
    return {
      id: "break-s1",
      sessionId: "s1",
      ts: "2026-01-02T14:02:00Z",
      provider: "opencode",
      kind: "session_break",
      turnId: "break-s1",
      breakKind: "reset",
      ...overrides,
    };
  }

  it("3.2 — groupEvents maps session_break to a session_break item between eras", () => {
    const items = groupEvents([
      userEvent("t1", "before"),
      textEvent("a1", "t1", "old reply"),
      breakEvent(),
      userEvent("t2", "after"),
    ]);
    expect(items.map((i) => i.type)).toEqual(["user", "assistant", "session_break", "user"]);
    const brk = items.find((i) => i.type === "session_break");
    expect(brk).toMatchObject({ type: "session_break", kind: "reset", id: "break-s1" });
  });

  it("3.2 — a switch break carries kind + providers + summary text", () => {
    const items = groupEvents([
      breakEvent({ breakKind: "switch", fromProvider: "claude", toProvider: "opencode", text: "handoff summary" }),
    ]);
    const brk = items.find((i) => i.type === "session_break");
    expect(brk).toMatchObject({
      type: "session_break",
      kind: "switch",
      fromProvider: "claude",
      toProvider: "opencode",
      text: "handoff summary",
    });
  });

  it("the carried summary turn (silent user row) is not a human bubble; the card holds its text", () => {
    const events: NormalizedEvent[] = [
      breakEvent({ carryOver: "summary", text: "Goal: finish the tokenizer." }),
      { id: "u-carried", sessionId: "s1", ts: "", provider: "claude", kind: "user", turnId: "t-carried", silent: true, text: "Goal: finish the tokenizer." },
      userEvent("t2", "now add tests"),
    ];
    const { container } = render(<MessageList events={events} pending={[]} />);
    // The silent row neither renders as a bubble nor leaks the text outside the card.
    expect(container.querySelectorAll(".chat-user-bubble, .user-message").length).toBeLessThanOrEqual(1);
    expect(screen.getAllByText(/now add tests/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Goal: finish the tokenizer/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Show summary/ }));
    expect(screen.getAllByText(/Goal: finish the tokenizer/)).toHaveLength(1);
  });

  it("3.T1 — MessageList renders the reset break card between messages", () => {
    const events: NormalizedEvent[] = [
      userEvent("t1", "before"),
      textEvent("a1", "t1", "old reply"),
      breakEvent(),
      userEvent("t2", "after"),
    ];
    const { container } = render(<MessageList events={events} pending={[]} />);
    const card = container.querySelector(".chat-session-break__card");
    expect(card).toBeTruthy();
    expect(card!.textContent).toContain("Agent restarted");
  });

  it("3.T1 — MessageList renders a switch break card with provider chips", () => {
    const events: NormalizedEvent[] = [
      userEvent("t1", "before"),
      breakEvent({ breakKind: "switch", fromProvider: "claude", toProvider: "opencode" }),
    ];
    const { container } = render(<MessageList events={events} pending={[]} />);
    const el = container.querySelector(".chat-session-break__card--switch");
    expect(el).toBeTruthy();
    expect(el!.textContent).toContain("Switched provider");
    expect(el!.textContent).toContain("claude");
    expect(el!.textContent).toContain("opencode");
  });

  it("groupEvents maps user, text deltas, thinking deltas, and tool calls to correct anchor keys", () => {
    const seqIndex = new Map<number, string>();
    const events: NormalizedEvent[] = [
      {
        sessionId: "s1",
        provider: "claude",
        id: "u1",
        kind: "user",
        text: "hello",
        turnId: "t1",
        ts: "2026-01-01T00:00:00Z",
        logSeq: 10,
      },
      {
        sessionId: "s1",
        provider: "claude",
        id: "th1",
        kind: "thinking",
        text: "let me think",
        turnId: "t1",
        ts: "2026-01-01T00:00:01Z",
        logSeq: 11,
      },
      {
        sessionId: "s1",
        provider: "claude",
        id: "th2",
        kind: "thinking",
        text: " more thought",
        turnId: "t1",
        ts: "2026-01-01T00:00:02Z",
        logSeq: 12,
      },
      {
        sessionId: "s1",
        provider: "claude",
        id: "tool1",
        toolId: "call_1",
        kind: "tool_use",
        toolName: "Bash",
        turnId: "t1",
        ts: "2026-01-01T00:00:03Z",
        logSeq: 13,
      },
      {
        sessionId: "s1",
        provider: "claude",
        id: "res1",
        toolId: "call_1",
        kind: "tool_result",
        toolName: "Bash",
        turnId: "t1",
        ts: "2026-01-01T00:00:04Z",
        logSeq: 14,
      },
      {
        sessionId: "s1",
        provider: "claude",
        id: "a1",
        kind: "text",
        text: "Hello",
        turnId: "t1",
        ts: "2026-01-01T00:00:05Z",
        logSeq: 15,
      },
      {
        sessionId: "s1",
        provider: "claude",
        id: "a2",
        kind: "text",
        text: " world!",
        turnId: "t1",
        ts: "2026-01-01T00:00:06Z",
        logSeq: 16,
      },
    ];

    const items = groupEvents(events, seqIndex);
    expect(items.length).toBeGreaterThan(0);

    // User anchored by u:<turnId ?? id>
    expect(seqIndex.get(10)).toBe("u:t1");
    // Thinking deltas mapped to same first thinking id th:th1
    expect(seqIndex.get(11)).toBe("th:th1");
    expect(seqIndex.get(12)).toBe("th:th1");
    // Tool use and tool result mapped to t:tool1
    expect(seqIndex.get(13)).toBe("t:tool1");
    expect(seqIndex.get(14)).toBe("t:tool1");
    // Text streaming deltas merged to same assistant id a:a1
    expect(seqIndex.get(15)).toBe("a:a1");
    expect(seqIndex.get(16)).toBe("a:a1");
  });

  it("navRef jumpTo / revealAnchor opens a collapsed tool run", async () => {
    const events = [
      userEvent("t1", "run command"),
      toolUseEvent("tool1", "t1", "2024-01-01T00:00:01.000Z", "Bash"),
    ];
    const navRef = { current: null as import("./messageNav").MessageNav | null };
    const { container } = render(<MessageList events={events} pending={[]} navRef={navRef} />);

    expect(navRef.current).toBeTruthy();

    const summaryBtn = container.querySelector<HTMLButtonElement>("button.chat-tool-run__summary");
    expect(summaryBtn).toBeTruthy();
    expect(container.querySelector(".chat-tool-run__body")).toBeTruthy();

    // Collapse the tool run
    fireEvent.click(summaryBtn!);
    expect(container.querySelector(".chat-tool-run__body")).toBeNull();

    // Jump to the tool anchor
    await act(async () => {
      await navRef.current!.scrollToAnchor("t:tool1");
    });

    // Tool run body should be open again
    expect(container.querySelector(".chat-tool-run__body")).toBeTruthy();
  });
});
describe("MessageList links", () => {
  it("a path clicked in a chat whose worktree is not active navigates to that chat's route, then opens the file there", async () => {
    const navigate = vi.fn((path: string) => {
      window.history.pushState({}, "", path);
      useWorkspaceStore.setState({ activeWorktreeId: "B" });
    });
    setLinkNavigator(navigate);
    const mockApi = {
      resolveLink: vi.fn().mockResolvedValue({ status: "ok", rel: "src/main.rs", kind: "file", size: 10, binary: false }),
      openFileDurable: vi.fn().mockResolvedValue({ paths: [] }),
    };
    useWorkspaceStore.setState({ activeWorktreeId: "A", activeDirectContextId: null, openFileTabsByWorktree: {}, activeFileTabIdxByWorktree: {} });
    window.history.pushState({}, "", "/worktree/A/s0");

    const { container } = render(
      <MessageList
        events={[textEvent("e1", "t1", "Look at `src/main.rs` for details")]}
        pending={[]}
        api={mockApi as unknown as ApiInstance}
        worktreeId="B"
        sessionId="s1"
        onForkTurn={vi.fn()}
      />,
    );
    fireEvent.click(container.querySelector("a.md-path-link")!);

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith("/worktree/B/s1");
      expect(useWorkspaceStore.getState().openFileTabsByWorktree["B"]).toContain("src/main.rs");
    });
    setLinkNavigator(null);
  });
});

describe("end-of-turn row", () => {
  const at = (s: string) => `2026-12-18T10:${s}Z`;
  const base = { sessionId: "s1", provider: "claude" } as const;
  const events: NormalizedEvent[] = [
    { ...base, id: "u1", ts: at("00:00"), kind: "user", role: "user", text: "go", turnId: "t1" },
    { ...base, id: "a1", ts: at("00:30"), kind: "text", role: "assistant", text: "done", turnId: "t1" },
    { ...base, id: "r1", ts: at("03:12"), kind: "result", turnId: "t1" },
  ];
  it("renders one row inside the last item for a finished turn, and none while active", () => {
    const { container, rerender } = render(<MessageList events={events} pending={[]} />);
    const rows = container.querySelectorAll(".chat-actions--agent");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.closest(".chat-vrow")!.getAttribute("aria-posinset")).toBe("2");
    expect(rows[0]!.textContent).toContain("Worked for 3m 12s");
    expect(container.querySelectorAll(".chat-vrow")).toHaveLength(2);
    rerender(<MessageList events={events} pending={[]} turnActive />);
    expect(container.querySelector(".chat-actions--agent")).toBeNull();
  });
});

describe("MessageList block gap (tool run / thinking)", () => {
  // user, thinking, toolRun A, text (splits runs), toolRun B, toolRun C(after thinking), assistant
  function blockEvents(): NormalizedEvent[] {
    return [
      userEvent("t1", "go"),
      thinkingEvent("th1", "t1", "hmm", "2024-01-01T00:00:00.000Z"),
      toolUseEvent("u1", "t1", "2024-01-01T00:00:01.000Z"),
      toolResultEvent("r1", "u1", "t1", "completed", "2024-01-01T00:00:02.000Z"),
      { id: "a1", sessionId: "s1", ts: "2024-01-01T00:00:03.000Z", provider: "claude", kind: "text", role: "assistant", text: "mid", turnId: "t1" },
      toolUseEvent("u2", "t1", "2024-01-01T00:00:04.000Z"),
      toolResultEvent("r2", "u2", "t1", "completed", "2024-01-01T00:00:05.000Z"),
      { id: "a2", sessionId: "s1", ts: "2024-01-01T00:00:06.000Z", provider: "claude", kind: "text", role: "assistant", text: "end", turnId: "t1" },
    ];
  }

  it("flow mode: only a block directly above another block gets --block-gap; prose neighbours and the last row keep 12px", () => {
    const events = blockEvents();
    const items = mergeToolRuns(groupEvents(events));
    const { container } = render(<MessageList events={events} pending={[]} />);
    const rows = Array.from(container.querySelectorAll(".chat-vrow--flow"));
    expect(rows).toHaveLength(items.length);
    items.forEach((it, i) => {
      const next = items[i + 1];
      const block = (x?: { type: string }) => x?.type === "toolRun" || x?.type === "thinking";
      const expected = block(it) && block(next) && !rows[i]!.querySelector(".chat-actions");
      expect(rows[i]!.classList.contains("chat-vrow--block-gap")).toBe(expected);
    });
    // Never on the last row.
    expect(rows[rows.length - 1]!.classList.contains("chat-vrow--block-gap")).toBe(false);
    // Never on a row followed by prose.
    const toolIdx = items.findIndex((i) => i.type === "toolRun");
    expect(toolIdx).toBeGreaterThan(-1);
    expect(items[toolIdx + 1]!.type).toBe("assistant");
    expect(rows[toolIdx]!.classList.contains("chat-vrow--block-gap")).toBe(false);
  });

  it("flow mode: two adjacent tool runs (separated by a thinking block) get the tight gap", () => {
    const events: NormalizedEvent[] = [
      userEvent("t1", "go"),
      toolUseEvent("u1", "t1", "2024-01-01T00:00:01.000Z"),
      toolResultEvent("r1", "u1", "t1", "completed", "2024-01-01T00:00:02.000Z"),
      thinkingEvent("th1", "t1", "hmm", "2024-01-01T00:00:03.000Z"),
      toolUseEvent("u2", "t1", "2024-01-01T00:00:04.000Z"),
      toolResultEvent("r2", "u2", "t1", "completed", "2024-01-01T00:00:05.000Z"),
    ];
    const items = mergeToolRuns(groupEvents(events));
    const types = items.map((i) => i.type);
    const { container } = render(<MessageList events={events} pending={[]} />);
    const rows = Array.from(container.querySelectorAll(".chat-vrow--flow"));
    const tight = rows.map((r) => r.classList.contains("chat-vrow--block-gap"));
    types.forEach((t, i) => {
      const nt = types[i + 1];
      const b = (x?: string) => x === "toolRun" || x === "thinking";
      expect(tight[i]).toBe(b(t) && b(nt) && !rows[i]!.querySelector(".chat-actions"));
    });
    expect(tight.some(Boolean)).toBe(true);
  });

  it("virtual mode: the same per-row class is applied to windowed rows", async () => {
    const mountDiv = document.createElement("div");
    document.body.appendChild(mountDiv);
    stubScroller(mountDiv);
    try {
      // 60 turns of (user, tool, tool-after-thinking): enough items to virtualize.
      const events: NormalizedEvent[] = [];
      for (let i = 0; i < 40; i++) {
        const t = `t${i}`;
        events.push(
          userEvent(t, `q${i}`),
          toolUseEvent(`u${i}`, t, "2024-01-01T00:00:01.000Z"),
          toolResultEvent(`r${i}`, `u${i}`, t, "completed", "2024-01-01T00:00:02.000Z"),
          thinkingEvent(`th${i}`, t, "hmm", "2024-01-01T00:00:03.000Z"),
          toolUseEvent(`v${i}`, t, "2024-01-01T00:00:04.000Z"),
          toolResultEvent(`s${i}`, `v${i}`, t, "completed", "2024-01-01T00:00:05.000Z"),
          { id: `a${i}`, sessionId: "s1", ts: "2024-01-01T00:00:06.000Z", provider: "claude", kind: "text", role: "assistant", text: `end ${i}`, turnId: t },
        );
      }
      const items = mergeToolRuns(groupEvents(events));
      const { container } = render(<MessageList events={events} pending={[]} />, { container: mountDiv });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(container.querySelector(".chat-vrow-sizer")).toBeTruthy();
      const rows = Array.from(container.querySelectorAll<HTMLElement>(".chat-vrow"));
      expect(rows.length).toBeGreaterThan(0);
      const b = (x?: string) => x === "toolRun" || x === "thinking";
      let sawTight = false;
      for (const r of rows) {
        const i = Number(r.dataset.rowIndex);
        const expected = b(items[i]!.type) && b(items[i + 1]?.type) && !r.querySelector(".chat-actions");
        expect(r.classList.contains("chat-vrow--block-gap")).toBe(expected);
        sawTight ||= expected;
      }
      expect(sawTight).toBe(true);
    } finally {
      document.body.removeChild(mountDiv);
    }
  });
});

describe("MessageList: a window cut inside a turn", () => {
  // The active turn's open thinking renders no row.
  const thinking = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ ...thinkingEvent(`h${from + i}`, "t1", "hmm"), logSeq: from + i }));
  const props = { pending: [], hasMore: true, turnActive: true };

  it("loads earlier once when nothing is visible, and not again after a failed load", async () => {
    const onLoadEarlier = vi.fn(() => Promise.reject(new Error("offline")));
    const { rerender } = render(<MessageList {...props} events={thinking(10, 12)} onLoadEarlier={onLoadEarlier} />);
    await act(async () => {});
    rerender(<MessageList {...props} events={thinking(10, 13)} onLoadEarlier={onLoadEarlier} />);
    await act(async () => {});
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it("leaves a hidden window at the row cap alone, also across live appends", async () => {
    const onLoadEarlier = vi.fn();
    const { rerender } = render(<MessageList {...props} events={thinking(1, 2000)} onLoadEarlier={onLoadEarlier} />);
    rerender(<MessageList {...props} events={thinking(1, 2001)} onLoadEarlier={onLoadEarlier} />);
    await act(async () => {});
    expect(onLoadEarlier).not.toHaveBeenCalled();
  });

  it("an orphan tool_result renders in place, merges once its tool_use loads, and has a seq anchor", () => {
    const tail = [
      { ...toolResultEvent("r1", "u1", "t1"), logSeq: 11 },
      { ...textEvent("a1", "t1", "done"), logSeq: 12 },
    ];
    const anchors = new Map<number, string>();
    expect(groupEvents(tail, anchors).map((i) => i.type)).toEqual(["tool", "assistant"]);
    expect([...anchors.keys()]).toEqual([11, 12]);
    const merged = groupEvents([{ ...toolUseEvent("u1", "t1"), logSeq: 10 }, ...tail], anchors);
    expect(merged.map((i) => i.type)).toEqual(["tool", "assistant"]);
    expect(anchors.get(11)).toBe(anchors.get(10));
  });
});


describe("MessageList on a window cut inside one long turn", () => {
  const rows = (count: number): NormalizedEvent[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `cut${i}`,
      sessionId: "s1",
      ts: "2026-12-18T10:00:00Z",
      provider: "claude",
      kind: i === count - 1 ? "text" : "thinking",
      text: "x",
      turnId: "t1",
      logSeq: i + 10,
    }));

  it("says the copy button copies only the loaded part", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
    render(<MessageList events={rows(2)} pending={[]} hasMore onLoadEarlier={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy loaded part" }));
    await waitFor(() => expect(screen.getByText("Copy loaded part", { selector: '[role="status"]' })).toBeTruthy());
  });

  it("offers the entire history by row count for a one-turn chat", () => {
    const props = { pending: [], hasMore: true, onLoadEarlier: () => {}, onLoadAll: () => {} };
    const { rerender } = render(<MessageList events={rows(5)} {...props} />);
    expect(screen.queryByRole("button", { name: "Load entire history" })).toBeNull();
    rerender(<MessageList events={rows(2000)} {...props} />);
    expect(screen.getByRole("button", { name: "Load entire history" })).toBeTruthy();
  });
});

describe("groupEvents tool call end", () => {
  it("ends a call at its terminal status, not at early content, and never reopens it", () => {
    const events = [
      { kind: "tool_use", toolStatus: "pending" },
      { kind: "tool_result", toolStatus: "pending", toolResult: { content: "desc" } },
      { kind: "tool_result", toolStatus: "completed", toolResult: { content: "out" } },
      { kind: "tool_result", toolStatus: "pending" },
    ].map((e, i) => ({ ...e, id: `e${i}`, ts: `2026-01-01T00:00:0${i}Z`, sessionId: "s", provider: "claude", turnId: "t", toolId: "tc", toolName: "Bash" }) as NormalizedEvent);
    const tool = (n: number) => groupEvents(events.slice(0, n)).find((i) => i.type === "tool") as { status?: string; resultTs?: string };
    expect(tool(2).resultTs).toBeUndefined();
    expect(tool(3).resultTs).toBe(events[2]!.ts);
    expect(tool(4)).toMatchObject({ status: "completed", resultTs: events[2]!.ts });
  });
});
