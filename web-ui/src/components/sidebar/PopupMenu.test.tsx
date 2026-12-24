import { fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MenuItem, PopupMenu } from "./PopupMenu";

afterEach(() => vi.useRealTimers());

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open
      </button>
      {open ? (
        <PopupMenu rect={new DOMRect()} label="Row" panelAttr="data-test-panel" onClose={() => setOpen(false)}>
          <MenuItem onClick={() => {}}>One</MenuItem>
          <MenuItem onClick={() => {}}>Two</MenuItem>
        </PopupMenu>
      ) : null}
    </>
  );
}

function openMenu() {
  render(
    <StrictMode>
      <Harness />
    </StrictMode>,
  );
  const opener = screen.getByRole("button", { name: "open" });
  opener.focus();
  fireEvent.click(opener);
  return opener;
}

describe("PopupMenu", () => {
  it("focuses the first item, moves with arrows and returns focus to the opener on Escape", () => {
    const opener = openMenu();
    const one = screen.getByRole("menuitem", { name: "One" });
    expect(document.activeElement).toBe(one);
    fireEvent.keyDown(one, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Two" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closes on a click whose target was removed before the event reached the document", () => {
    vi.useFakeTimers();
    openMenu();
    vi.advanceTimersByTime(1);
    const backdrop = document.body.appendChild(document.createElement("div"));
    backdrop.addEventListener("click", () => backdrop.remove());
    fireEvent.click(backdrop);
    vi.useRealTimers();
    return vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});
