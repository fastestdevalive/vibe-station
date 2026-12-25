import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyAnnouncer, MessageActions } from "./MessageActions";
import { TurnActionsContext } from "./revert/TurnActions";

vi.mock("@/lib/copyText", () => ({ copyText: vi.fn(async () => true) }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function click(name: string, index: number) {
  await act(async () => {
    fireEvent.click(screen.getAllByRole("button", { name })[index]!);
  });
}
const status = () => document.querySelector(".chat-actions__sr")?.textContent;

describe("CopyAnnouncer", () => {
  it("announces repeat copies and an earlier row's timer never clears the later message", async () => {
    render(
      <CopyAnnouncer>
        <MessageActions variant="agent" text="one" />
        <MessageActions variant="agent" text="two" />
      </CopyAnnouncer>,
    );
    await click("Copy reply", 0);
    await act(async () => void vi.advanceTimersByTime(10));
    expect(status()).toBe("Copied");
    await act(async () => void vi.advanceTimersByTime(1000));
    await click("Copy reply", 1);
    // clear-then-set: the repeat is a fresh announcement
    expect(status()).toBe("");
    await act(async () => void vi.advanceTimersByTime(10));
    expect(status()).toBe("Copied");
    // row 0's timer fires (~1.5s after its copy) but is no longer the latest announcer
    await act(async () => void vi.advanceTimersByTime(600));
    expect(status()).toBe("Copied");
    await act(async () => void vi.advanceTimersByTime(1000));
    expect(status()).toBe("");
  });
});

describe("turn actions", () => {
  const withActions = (row: ReactNode, onFork = vi.fn(), onRevert = vi.fn()) => {
    render(
      <TurnActionsContext.Provider value={{ busy: false, revert: { fromSeq: 5 }, onFork, onRevert }}>{row}</TurnActionsContext.Provider>,
    );
    return { onFork, onRevert };
  };
  const order = () =>
    [...document.querySelector(".chat-actions")!.children]
      .map((el) => el.getAttribute("aria-label") ?? el.className)
      .filter((name) => name !== "chat-actions__sr");

  it("a user row reads time, copy, fork, revert", () => {
    const { onFork, onRevert } = withActions(<MessageActions variant="user" text="hi" ts="2026-12-18T10:00:00Z" turnId="t1" seq={5} />);
    expect(order()).toEqual(["chat-actions__meta", "Copy message", "Fork from before this message", "Revert to before this message"]);
    fireEvent.click(screen.getByRole("button", { name: "Fork from before this message" }));
    fireEvent.click(screen.getByRole("button", { name: "Revert to before this message" }));
    expect(onFork).toHaveBeenCalledWith("t1", "before");
    expect(onRevert).toHaveBeenCalledWith("t1");
  });

  it("an agent row reads copy, fork, time", () => {
    const { onFork } = withActions(<MessageActions variant="agent" text="done" ts="2026-12-18T10:00:00Z" turnId="t1" />);
    expect(order()).toEqual(["Copy reply", "Fork from this reply", "chat-actions__meta"]);
    fireEvent.click(screen.getByRole("button", { name: "Fork from this reply" }));
    expect(onFork).toHaveBeenCalledWith("t1", "through");
  });

  it("a dimmed icon says why and does nothing", () => {
    const { onRevert } = withActions(<MessageActions variant="user" text="hi" turnId="t0" seq={1} />);
    const revert = screen.getByRole("button", { name: "Revert to before this message" });
    expect(revert.getAttribute("aria-disabled")).toBe("true");
    expect(revert.getAttribute("title")).toBe("This message is older than file checkpoints");
    fireEvent.click(revert);
    expect(onRevert).not.toHaveBeenCalled();
  });
});
