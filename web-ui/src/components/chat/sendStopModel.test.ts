import { describe, expect, it } from "vitest";
import { sendStopState, type SendStopInput } from "./sendStopModel";

const base: SendStopInput = {
  busy: false,
  stopPending: false,
  hasContent: false,
  canSteer: false,
  hasAttachments: false,
  hasMentions: false,
  hasReview: false,
  queuedCount: 0,
  sending: false,
  disabled: false,
  sendBlockedReason: undefined,
  accountLimited: false,
  enterIsSendNow: false,
};
const st = (o: Partial<SendStopInput>) => sendStopState({ ...base, ...o });

describe("sendStopState — one test per table row", () => {
  it("idle, empty: Stop hidden, Send disabled", () => {
    const s = st({});
    expect(s.stop.visible).toBe(false);
    expect(s.stop.enabled).toBe(false);
    expect(s.send.enabled).toBe(false);
    expect(s.send.tooltip).toBe("Send message");
  });

  it("idle, with content: Send enabled (send)", () => {
    const s = st({ hasContent: true });
    expect(s.stop.visible).toBe(false);
    expect(s.send).toMatchObject({ enabled: true, mode: "send", tooltip: "Send message", ariaLabel: "Send message" });
  });

  it("working, empty: Stop enabled, Send disabled with the type-a-message tip", () => {
    const s = st({ busy: true });
    expect(s.stop).toMatchObject({ visible: true, enabled: true, label: "Stop", ariaBusy: false });
    expect(s.send.enabled).toBe(false);
    expect(s.send.tooltip).toBe("Type a message to queue or steer");
  });

  it("working, text, canSteer and nothing else: steer", () => {
    const s = st({ busy: true, hasContent: true, canSteer: true });
    expect(s.stop.enabled).toBe(true);
    expect(s.send).toMatchObject({
      enabled: true,
      mode: "steer",
      tooltip: "Interrupts and steers the running turn. Cmd/Ctrl+Enter queues instead",
    });
  });

  it.each([
    ["attachments", { hasAttachments: true }],
    ["mentions", { hasMentions: true }],
    ["a review chip", { hasReview: true }],
    ["a queued turn", { queuedCount: 1 }],
    ["no steer support", { canSteer: false }],
  ] as const)("working, text, but %s: queue", (_n, o) => {
    const s = st({ busy: true, hasContent: true, canSteer: true, ...o });
    expect(s.send).toMatchObject({
      enabled: true,
      mode: "queue",
      tooltip: "Sends after the current turn finishes",
    });
  });

  it("stopping: Stop disabled + Stopping… + aria-busy; Send always queues", () => {
    const s = st({ busy: true, stopPending: true, hasContent: true, canSteer: true });
    expect(s.stop).toMatchObject({ visible: true, enabled: false, label: "Stopping…", ariaBusy: true });
    expect(s.send).toMatchObject({ enabled: true, mode: "queue", tooltip: "Queues until the turn has stopped" });
  });

  it("enter is send now, steerable: still steer", () => {
    const s = st({ busy: true, hasContent: true, canSteer: true, enterIsSendNow: true });
    expect(s.send).toMatchObject({
      enabled: true,
      mode: "steer",
      tooltip: "Interrupts and steers the running turn. Cmd/Ctrl+Enter queues instead",
    });
  });

  it.each([
    ["no steer support", { canSteer: false }],
    ["attachments", { canSteer: true, hasAttachments: true }],
    ["mentions", { canSteer: true, hasMentions: true }],
    ["a queued turn", { canSteer: true, queuedCount: 1 }],
    ["a pending approval", { canSteer: true, hasPendingApproval: true }],
  ] as const)("enter is send now, but %s: sendNow (interrupt + send now)", (_n, o) => {
    const s = st({ busy: true, hasContent: true, enterIsSendNow: true, ...o, canSteer: o.canSteer ?? true });
    expect(s.send).toMatchObject({
      enabled: true,
      mode: "sendNow",
      tooltip: "Interrupts the running turn and sends now. Cmd/Ctrl+Enter queues instead",
      ariaLabel: "Interrupts the running turn and sends now",
    });
  });

  it("enter is send now with a review chip still queues (review always forces FIFO)", () => {
    const s = st({ busy: true, hasContent: true, canSteer: true, enterIsSendNow: true, hasReview: true });
    expect(s.send).toMatchObject({
      enabled: true,
      mode: "queue",
      tooltip: "Sends after the current turn finishes",
    });
  });

  it("enter is send now while stopping still queues", () => {
    const s = st({ busy: true, stopPending: true, hasContent: true, canSteer: false, enterIsSendNow: true });
    expect(s.send).toMatchObject({ mode: "queue", tooltip: "Queues until the turn has stopped" });
  });

  it("enter is send now idle: plain send", () => {
    const s = st({ hasContent: true, enterIsSendNow: true });
    expect(s.send).toMatchObject({ enabled: true, mode: "send", tooltip: "Send message" });
  });

  it("stopping stays visible even if busy has already dropped", () => {
    expect(st({ stopPending: true }).stop.visible).toBe(true);
  });

  it("signed out / removed: Send disabled with the reason; Stop follows the working rules", () => {
    const idle = st({ hasContent: true, sendBlockedReason: "Signed out" });
    expect(idle.send).toMatchObject({ enabled: false, tooltip: "Signed out" });
    expect(idle.stop.visible).toBe(false);
    const working = st({ busy: true, hasContent: true, sendBlockedReason: "Account removed" });
    expect(working.stop.enabled).toBe(true);
    expect(working.send).toMatchObject({ enabled: false, tooltip: "Account removed" });
  });

  it("limited: Send enabled, tooltip gains (Limited)", () => {
    const s = st({ hasContent: true, accountLimited: true });
    expect(s.send.enabled).toBe(true);
    expect(s.send.tooltip).toBe("Send message (Limited)");
    expect(st({ busy: true, hasContent: true, canSteer: true, accountLimited: true }).send.tooltip).toMatch(
      /queues instead \(Limited\)$/,
    );
  });

  it("reset pending: Stop and Send disabled, tooltip says so", () => {
    const s = st({ busy: true, hasContent: true, disabled: true });
    expect(s.stop.enabled).toBe(false);
    expect(s.send).toMatchObject({ enabled: false, tooltip: "Reset in progress" });
  });

  it("send in flight: Send disabled, Stop unchanged", () => {
    const s = st({ busy: true, hasContent: true, sending: true });
    expect(s.send.enabled).toBe(false);
    expect(s.stop.enabled).toBe(true);
  });
});
