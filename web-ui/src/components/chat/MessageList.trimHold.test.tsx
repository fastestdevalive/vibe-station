import { act, fireEvent, render } from "@testing-library/react";
import { useEffect, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { NormalizedEvent } from "@/api/types";
import * as chatSnapshotCache from "@/hooks/chatSnapshotCache";
import { useChat } from "@/hooks/useChat";
import { ev, makeApi } from "@/hooks/useChat.testApi";
import { MessageList } from "./MessageList";

/** `useChat` and `MessageList`, wired for trimming as `ChatPane` wires them. */
function Chat({ api, onEvents }: { api: ApiInstance; onEvents: (events: NormalizedEvent[]) => void }) {
  const chat = useChat(api, "s1", true);
  const [hold, setHold] = useState(false);
  const { setCanTrim } = chat;
  useEffect(() => setCanTrim(!hold), [hold, setCanTrim]);
  onEvents(chat.events);
  return (
    <div data-testid="scroller">
      <MessageList
        events={chat.events}
        pending={[]}
        turnActive
        hasMore={chat.hasMore}
        loadingEarlier={chat.loadingEarlier}
        onLoadEarlier={() => chat.loadEarlier()}
        onTrimHoldChange={setHold}
      />
    </div>
  );
}

const row = (seq: number, over: Partial<NormalizedEvent> = {}) =>
  ev(`e${seq}`, { kind: "text", role: "assistant", text: "x ", turnId: "t1", logSeq: seq, ...over });
const rows = (from: number, count: number, make: (seq: number) => NormalizedEvent = row) =>
  Array.from({ length: count }, (_, i) => make(from + i));
const userRow = (seq: number) => row(seq, { kind: "user", role: "user" });
const mixedRow = (seq: number) =>
  seq % 2 ? row(seq, { kind: "tool_use", toolId: `tool${seq}`, toolName: "Read" }) : row(seq);

/** Stream `history` then `run` live rows, with a viewport that starts scrolled far below a tall
 *  transcript and, after a trim, collapses to content that fits (top edge on screen). */
async function stream(history: NormalizedEvent[], run: NormalizedEvent[]) {
  const api = makeApi();
  (api.getTranscriptPage as ReturnType<typeof vi.fn>).mockImplementation(async (_id: string, before: number) => ({
    events: rows(before - 600, 600),
    oldestSeq: before - 600,
    hasMore: true,
    turnsBefore: 0,
  }));
  let events: NormalizedEvent[] = [];
  const view = render(<Chat api={api as unknown as ApiInstance} onEvents={(e) => (events = e)} />);
  const scroller = view.getByTestId("scroller");
  let collapsed = false;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => (collapsed ? 600 : 100_000) });
  Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => (collapsed ? 0 : 99_400), set: () => {} });
  await act(async () => {
    api.emit({ type: "chat:replay", sessionId: "s1", events: history, oldestSeq: history[0]!.logSeq!, hasMore: true, turnsBefore: 0 });
  });
  const scroll = () =>
    act(async () => {
      fireEvent.scroll(scroller);
    });
  const append = async (live: NormalizedEvent[]) => {
    for (let at = 0; at < live.length; at += 1_000) {
      const head = events[0]!.logSeq!;
      await act(async () => {
        for (const event of live.slice(at, at + 1_000)) api.emit({ type: "session:message", sessionId: "s1", event });
      });
      // The browser clamps `scrollTop` when a trim shrinks the content: a scroll event.
      if (events[0]!.logSeq! > head) {
        collapsed = true;
        await scroll();
      }
    }
  };
  await append(run);
  return {
    requests: () => api.getTranscriptPage.mock.calls.length,
    loaded: () => events.length,
    append,
    /** The content is tall again and the view is back at its bottom. */
    grow: async () => {
      collapsed = false;
      await scroll();
    },
  };
}

beforeEach(() => chatSnapshotCache.clear());

// Thousands of live rows through a rendered list: slow on a loaded machine.
describe("MessageList trim hold: a trimmed window that collapses does not loop on load-earlier", { timeout: 30_000 }, () => {
  it("one user row and a text run longer than the live cap", async () => {
    const chat = await stream([userRow(100_000)], rows(100_001, 8_000));
    expect(chat.requests()).toBe(1);
    expect(chat.loaded()).toBeGreaterThan(5_000);
  });

  it("1,000 mixed rows and a text run longer than the trim zone", async () => {
    const history = [userRow(100_000), ...rows(100_001, 999, mixedRow)];
    const chat = await stream(history, rows(101_000, 8_000));
    expect(chat.requests()).toBe(1);
    expect(chat.loaded()).toBeGreaterThan(5_000);
  });

  it("trims again once the row that was newest has scrolled off", async () => {
    const chat = await stream([userRow(100_000)], rows(100_001, 6_000, mixedRow));
    expect(chat.loaded()).toBeGreaterThan(5_000);
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { top: 0, bottom: this.hasAttribute("data-row-index") ? -1 : 0 } as DOMRect;
    });
    await chat.grow();
    rect.mockRestore();
    await chat.append(rows(106_001, 10));
    // Trimmed, then one page for the edge the trim brought back on screen, and held again.
    expect(chat.loaded()).toBeLessThan(5_000);
    expect(chat.requests()).toBe(2);
  });
});
