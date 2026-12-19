import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyAnnouncer, MessageActions } from "./MessageActions";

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
