import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ToolCallEntry } from "../toolFormat";
import { FileEditGroup } from "./FileEditGroup";

const edit = (id: string, path: string, o: Partial<ToolCallEntry> = {}): ToolCallEntry => ({
  id,
  toolName: "Edit",
  toolKind: "edit",
  diffs: [{ path, oldText: "a\n", newText: "b\n" }],
  ...o,
});

describe("FileEditGroup", () => {
  it("a single file renders one block without an outline header", () => {
    render(<FileEditGroup tools={[edit("t1", "/a.ts")]} />);
    expect(document.querySelectorAll(".file-edit").length).toBe(1);
    expect(document.querySelector(".file-edit-group__header")).toBeNull();
  });

  it("many files: 'Edited N files', all blocks open", () => {
    render(<FileEditGroup tools={[edit("t1", "/a.ts"), edit("t2", "/b.ts"), edit("t3", "/c.ts")]} />);
    expect(screen.getByText("Edited 3 files")).toBeTruthy();
    const heads = [...document.querySelectorAll<HTMLElement>(".file-edit__header")].map((h) => h.getAttribute("aria-expanded"));
    expect(heads).toEqual(["true", "true", "true"]);
  });

  it("partial failure reads 'Edited 3 of 4 files'", () => {
    render(
      <FileEditGroup
        tools={[edit("t1", "/a.ts"), edit("t2", "/b.ts"), edit("t3", "/c.ts", { status: "failed" }), edit("t4", "/d.ts")]}
      />,
    );
    expect(screen.getByText("Edited 3 of 4 files")).toBeTruthy();
    expect(document.querySelector(".file-edit--failed")).toBeTruthy();
  });

  it("the same file twice stays two blocks in order", () => {
    render(<FileEditGroup tools={[edit("t1", "/a.ts"), edit("t2", "/a.ts")]} />);
    expect(document.querySelectorAll(".file-edit").length).toBe(2);
  });

  it("more than 6 files shows 'Show N more files'", () => {
    const tools = Array.from({ length: 8 }, (_, i) => edit(`t${i}`, `/f${i}.ts`));
    render(<FileEditGroup tools={tools} />);
    expect(document.querySelectorAll(".file-edit").length).toBe(6);
    fireEvent.click(screen.getByText("Show 2 more files"));
    expect(document.querySelectorAll(".file-edit").length).toBe(8);
  });
});
