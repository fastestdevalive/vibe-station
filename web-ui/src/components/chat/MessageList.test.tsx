import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { NormalizedEvent } from "@/api/types";
import { createMockApi } from "@/api/mock";
import { MessageList, groupEvents, mergeToolRuns } from "./MessageList";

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
    // sentinel div may follow it).
    const list = container.querySelector(".chat-message-list")!;
    const lastMeaningfulChild = list.children[list.children.length - 2];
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
      container.scrollTop = 0; // distance = 1000 - 0 - 300 = 700, >= 80 → not near bottom
      act(() => ro.trigger());
      expect(container.scrollTop).toBe(0);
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
      act(() => ro.trigger());
      Object.defineProperty(container, "clientHeight", { value: 280, configurable: true });
      act(() => ro.trigger());
      expect(container.scrollTop).toBe(300);
    } finally {
      ro.restore();
    }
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
        act(() => ro.trigger());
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
        act(() => ro.trigger());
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

  it("2.T3 — pending.length growing (own send) forces scroll even when atBottom is false", () => {
    const { container, rerender } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
    stubMetrics(container, 1000, 300);
    container.scrollTop = 0;
    fireEvent.scroll(container); // atBottomRef -> false
    stubMetrics(container, 1200, 300); // content grew further (the new pending bubble)
    rerender(
      <MessageList
        events={[userEvent("t1", "hi")]}
        pending={[{ turnId: "p1", message: "just sent", attachments: [], queued: false }]}
      />,
    );
    expect(container.scrollTop).toBe(1200);
  });

  it("2.T4 — jump-to-bottom button: absent when atBottom, appears + works when scrolled away, unmounts once back at bottom", () => {
    const { container } = render(<MessageList events={[userEvent("t1", "hi")]} pending={[]} />);
    expect(screen.queryByRole("button", { name: "Jump to latest message" })).toBeNull();

    stubMetrics(container, 1000, 300);
    container.scrollTop = 0; // distance = 700 → far from bottom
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
    container.scrollTop = 0; // distance = 700 → scrolled away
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
