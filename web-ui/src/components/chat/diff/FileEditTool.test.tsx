import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ToolCallEntry } from "../toolFormat";
import { FileEditTool } from "./FileEditTool";

const edit = (id: string, o: Partial<ToolCallEntry> = {}): ToolCallEntry => ({
  id,
  toolName: "Edit",
  toolKind: "edit",
  diffs: [{ path: "/a.ts", oldText: "a\n", newText: "b\n" }],
  ...o,
});

describe("FileEditTool", () => {
  it("one path renders one open block", () => {
    render(<FileEditTool tool={edit("t1")} />);
    expect(document.querySelectorAll(".file-edit").length).toBe(1);
    expect(document.querySelector(".file-edit__header")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("a tool touching two paths renders one block per path, in order", () => {
    render(
      <FileEditTool
        tool={edit("t1", {
          diffs: [
            { path: "/a.ts", oldText: "a\n", newText: "b\n" },
            { path: "/b.ts", oldText: "a\n", newText: "b\n" },
          ],
        })}
      />,
    );
    const names = [...document.querySelectorAll(".file-edit__new-name")].map((n) => n.textContent);
    expect(names).toEqual(["a.ts", "b.ts"]);
  });

  it("before any diff arrives it still renders the block from the target path", () => {
    render(<FileEditTool tool={edit("t1", { diffs: undefined, locations: [{ path: "/c.ts" }] })} live />);
    expect(document.querySelectorAll(".file-edit").length).toBe(1);
    expect(document.querySelector(".file-edit__running")).toBeTruthy();
  });
});
