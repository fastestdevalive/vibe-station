import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SendStopControls } from "./SendStopControls";
import { sendStopState, type SendStopInput } from "./sendStopModel";

const base: SendStopInput = {
  busy: true, stopPending: false, hasContent: false, canSteer: false, hasAttachments: false,
  hasMentions: false, hasReview: false, queuedCount: 0, sending: false, disabled: false,
  sendBlockedReason: undefined, accountLimited: false,
};
const view = (o: Partial<SendStopInput>, onStop = vi.fn(), onSend = vi.fn()) => {
  const ui = (inp: Partial<SendStopInput>) => (
    <SendStopControls state={sendStopState({ ...base, ...inp })} onStop={onStop} onSend={onSend} />
  );
  const r = render(ui(o));
  return { ...r, rerenderWith: (inp: Partial<SendStopInput>) => r.rerender(ui(inp)), onStop, onSend };
};

describe("SendStopControls", () => {
  it("Stop precedes Send in DOM order", () => {
    const { container } = view({});
    const kids = [...container.children];
    expect(kids[0]!.classList.contains("chat-stop-btn")).toBe(true);
    expect(kids[1]!.classList.contains("chat-composer__send")).toBe(true);
  });

  it("keeps the Stop slot rendered but hidden when idle (no layout shift)", () => {
    const { container, rerenderWith } = view({ busy: false });
    const stop = container.querySelector(".chat-stop-btn") as HTMLButtonElement;
    expect(stop.dataset.hidden).toBe("true");
    expect(stop.getAttribute("aria-hidden")).toBe("true");
    expect(stop.tabIndex).toBe(-1);
    rerenderWith({ busy: true });
    expect(container.querySelector(".chat-stop-btn")).toBe(stop);
    expect(stop.dataset.hidden).toBeUndefined();
  });

  it("shows Stopping… with aria-busy and a disabled button", () => {
    view({ stopPending: true });
    const stop = screen.getByRole("button", { name: "Stop turn" }) as HTMLButtonElement;
    expect(stop.getAttribute("aria-busy")).toBe("true");
    expect(stop.disabled).toBe(true);
    expect(stop.textContent).toBe("Stopping…");
  });

  it("ignores repeat clicks until stopPending arrives", () => {
    const { onStop, rerenderWith } = view({});
    const stop = screen.getByRole("button", { name: "Stop turn" });
    fireEvent.click(stop);
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
    rerenderWith({ stopPending: true });
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("re-arms Stop after the turn ended", () => {
    const { onStop, rerenderWith } = view({});
    fireEvent.click(screen.getByRole("button", { name: "Stop turn" }));
    rerenderWith({ busy: false });
    rerenderWith({ busy: true });
    fireEvent.click(screen.getByRole("button", { name: "Stop turn" }));
    expect(onStop).toHaveBeenCalledTimes(2);
  });

  it("Send carries the model's tooltip, label and enabled state", () => {
    const { onSend } = view({ hasContent: true, canSteer: true });
    const send = screen.getByRole("button", { name: "Interrupts and steers the running turn" }) as HTMLButtonElement;
    expect(send.title).toMatch(/Cmd\/Ctrl\+Enter queues instead/);
    fireEvent.click(send);
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});
