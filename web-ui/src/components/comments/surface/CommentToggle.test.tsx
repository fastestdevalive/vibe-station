import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommentToggle } from "./CommentToggle";

function mount(bareKey: boolean) {
  const onActiveChange = vi.fn();
  render(
    <>
      <input aria-label="field" />
      {/* Stands in for a device screen, which keeps the keys it forwards. */}
      <div data-testid="device" onKeyDown={(e) => e.preventDefault()} />
      <CommentToggle
        active={false}
        onActiveChange={onActiveChange}
        openCount={0}
        hasComments={false}
        listOpen={false}
        onListOpenChange={() => undefined}
        bareKey={bareKey}
      />
    </>,
  );
  return onActiveChange;
}

describe("CommentToggle plain C", () => {
  it("toggles, except while typing, with a modifier, or when the key was taken", () => {
    const onActiveChange = mount(true);
    fireEvent.keyDown(document.body, { key: "c" });
    expect(onActiveChange).toHaveBeenCalledExactlyOnceWith(true);

    onActiveChange.mockClear();
    fireEvent.keyDown(document.querySelector("input")!, { key: "c" });
    fireEvent.keyDown(document.querySelector('[data-testid="device"]')!, { key: "c" });
    fireEvent.keyDown(document.body, { key: "c", metaKey: true });
    fireEvent.keyDown(document.body, { key: "c", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "c", repeat: true });
    expect(onActiveChange).not.toHaveBeenCalled();
  });

  it("is not blocked by another pane's dialog, only by an app-wide one", () => {
    const onActiveChange = mount(true);
    const host = document.body.appendChild(document.createElement("div"));
    host.innerHTML = '<div class="pane-dialog-host"><div aria-modal="true"></div></div>';
    fireEvent.keyDown(document.body, { key: "c" });
    expect(onActiveChange).toHaveBeenCalledOnce();

    host.innerHTML = '<div aria-modal="true"></div>';
    fireEvent.keyDown(document.body, { key: "c" });
    expect(onActiveChange).toHaveBeenCalledOnce();
    host.remove();
  });

  it("is off unless asked for", () => {
    const onActiveChange = mount(false);
    fireEvent.keyDown(document.body, { key: "c" });
    expect(onActiveChange).not.toHaveBeenCalled();
  });
});
