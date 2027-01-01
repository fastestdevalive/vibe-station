import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MapFind } from "./MapFind";
import type { MapPlace, MapScene } from "./model/types";

const places = ["a", "b"].map((id) => ({ id, kind: "worktree", name: id }) as MapPlace);
const scene = { lines: [{ places }], groups: [], allAgents: [] } as unknown as MapScene;

afterEach(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);

describe("find on the map", () => {
  it("scrolls to the row the arrows are on, and names it for a screen reader", () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled(this.textContent);
    };
    render(<MapFind scene={scene} onSelect={() => {}} onClose={() => {}} />);
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(scrolled).toHaveBeenLastCalledWith("b");
    expect(input.getAttribute("aria-activedescendant")).toBe(screen.getByRole("option", { name: "b" }).id);
  });
});
