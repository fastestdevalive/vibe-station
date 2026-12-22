import { beforeEach, describe, expect, it } from "vitest";
import type { NormalizedEvent } from "@/api/types";
import * as chatSnapshotCache from "./chatSnapshotCache";

function ev(i: number, kind: NormalizedEvent["kind"], extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { id: `e${i}`, sessionId: "s1", ts: "", provider: "claude", kind, logSeq: i, ...extra };
}

/** `count` events with logSeq = index; `user` turns at `userAt`, assistant text elsewhere. */
function transcript(count: number, userAt: number[], extra: (i: number) => Partial<NormalizedEvent> = () => ({})): NormalizedEvent[] {
  return Array.from({ length: count }, (_, i) =>
    userAt.includes(i) ? ev(i, "user", { role: "user", turnId: `t${i}`, ...extra(i) }) : ev(i, "text", { role: "assistant" }),
  );
}

function saveEvents(events: NormalizedEvent[], opts: { hasMore?: boolean; turnsBefore?: number | null } = {}) {
  chatSnapshotCache.save("s1", {
    events,
    hasMore: opts.hasMore ?? false,
    userTurnIds: new Set(),
    turnsBefore: opts.turnsBefore,
    latestSeq: events[events.length - 1]?.logSeq ?? null,
    savedAt: 0,
  });
}

describe("chatSnapshotCache.save", () => {
  beforeEach(() => {
    chatSnapshotCache.clear();
  });

  it("cuts an over-long window at a user turn between the newest 1000 and 200 events", () => {
    saveEvents(transcript(1439, [0, 700]), { turnsBefore: 3 });
    const snap = chatSnapshotCache.restore("s1")!;
    expect(snap.events[0]!.id).toBe("e700");
    expect(snap.oldestSeq).toBe(700);
    expect(snap.hasMore).toBe(true);
    // The dropped turn (at 0) is added to the turns already before the window.
    expect(snap.turnsBefore).toBe(4);
  });

  it("cuts inside a turn when the window is one long turn", () => {
    saveEvents(transcript(1439, [0]), { turnsBefore: 3 });
    const snap = chatSnapshotCache.restore("s1")!;
    expect(snap.events).toHaveLength(1000);
    expect(snap.oldestSeq).toBe(439);
    expect(snap.hasMore).toBe(true);
    // The cut turn counts as before the window.
    expect(snap.turnsBefore).toBe(4);
  });

  it("keeps a mid-sized window whole when nothing but its start qualifies", () => {
    saveEvents(transcript(439, [300]), { turnsBefore: 2 });
    const snap = chatSnapshotCache.restore("s1")!;
    expect(snap.events).toHaveLength(439);
    expect(snap.oldestSeq).toBe(0);
    expect(snap.hasMore).toBe(false);
    expect(snap.turnsBefore).toBe(2);
  });

  it("a window at or under the cap is kept whole and hasMore is left as saved", () => {
    saveEvents(transcript(200, [0, 50]), { turnsBefore: 0 });
    let snap = chatSnapshotCache.restore("s1")!;
    expect(snap.events).toHaveLength(200);
    expect(snap.hasMore).toBe(false);
    expect(snap.turnsBefore).toBe(0);

    saveEvents(transcript(10, [0]), { hasMore: true, turnsBefore: 7 });
    snap = chatSnapshotCache.restore("s1")!;
    expect(snap.hasMore).toBe(true);
    expect(snap.turnsBefore).toBe(7);
  });

  it("an unknown turnsBefore stays unknown after a cut", () => {
    saveEvents(transcript(1439, [0, 700]));
    expect(chatSnapshotCache.restore("s1")!.turnsBefore).toBeNull();
  });

  it("a silent notice turn is not a boundary and does not count as a dropped turn", () => {
    saveEvents(transcript(1439, [0, 700], (i) => (i === 700 ? { silent: true } : {})), { turnsBefore: 0 });
    const snap = chatSnapshotCache.restore("s1")!;
    // The text after the silent row is a run start; the silent row itself is not picked.
    expect(snap.oldestSeq).toBe(701);
    expect(snap.turnsBefore).toBe(1);
  });
});
