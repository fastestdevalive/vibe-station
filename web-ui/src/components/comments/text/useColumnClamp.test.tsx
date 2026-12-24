import { fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it } from "vitest";
import { useColumnClamp } from "./useColumnClamp";

function Grid() {
  const ref = useRef<HTMLDivElement>(null);
  useColumnClamp(ref);
  return (
    <div ref={ref}>
      {(["old", "new"] as const).map((side) => (
        <div key={side} className="diff-line" data-side={side}>
          <span className="diff-line-text">{side}</span>
        </div>
      ))}
    </div>
  );
}

describe("side-by-side column clamp", () => {
  it("a drag started in one column can't select the other; Esc releases it", () => {
    const { getByText } = render(<Grid />);
    fireEvent.mouseDown(getByText("new"), { button: 0 });
    expect(getByText("old").style.getPropertyValue("user-select")).toBe("none");
    expect(getByText("new").style.getPropertyValue("user-select")).toBe("");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(getByText("old").style.getPropertyValue("user-select")).toBe("");
  });
});
