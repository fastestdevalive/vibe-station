import { expect, it } from "vitest";
import { makeThread } from "../testThreads";
import { threadStatus, turnProgress } from "./status";

it("treats a message state this build does not know as sent", () => {
  const message = { ...makeThread().messages[0]!, state: "delivered" as "sent" };
  const status = threadStatus(makeThread({ messages: [message] }));
  expect(status.unsent).toBeUndefined();
  expect(status.sent).toHaveLength(1);
});

it("shows a turn's state only while nothing on the comment has answered it", () => {
  const sent = { ...makeThread().messages[0]!, state: "sent" as const, sentTo: "s1", turnId: "turn" };
  const running = { ...sent, turn: { state: "running" as const, seq: 3 } };
  const answered = { ...sent, turn: { state: "answered" as const, seq: 3 } };
  const reply = { ...sent, id: "m2", author: "s1", turn: undefined };
  const draft = { ...sent, id: "m3", state: "draft" as const, turn: undefined };
  const cases = {
    running: [makeThread({ messages: [running] }), "running"],
    answered: [makeThread({ messages: [answered] }), "answered"],
    "a follow-up draft keeps it": [makeThread({ messages: [answered, draft] }), "answered"],
    "stopped, failed or a Terminal agent": [makeThread({ messages: [sent] }), undefined],
    "queued": [makeThread({ messages: [{ ...running, state: "sending" }] }), undefined],
    "agent replied": [makeThread({ messages: [answered, reply] }), undefined],
    resolved: [makeThread({ messages: [running], resolvedAt: "2026-01-01T00:00:00.000Z" }), undefined],
    "a state this build does not know": [makeThread({ messages: [{ ...sent, turn: { state: "paused" as "running", seq: 3 } }] }), undefined],
  } as const;
  for (const [name, [thread, want]] of Object.entries(cases)) expect(turnProgress(thread)?.state, name).toBe(want);
  // A sent card asks about its own message: an older one says nothing once a newer one went out.
  expect(turnProgress(makeThread({ messages: [answered, { ...answered, id: "m4" }] }), "m1")).toBeNull();
});
