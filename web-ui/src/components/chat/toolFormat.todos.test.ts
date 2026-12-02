import { describe, expect, it } from "vitest";
import { extractTodos, parseTodoResult } from "./toolFormat";

describe("extractTodos", () => {
  it("maps an opencode todos array + active todo into done/active/pending items", () => {
    const items = extractTodos("todoWrite", { todo: "b", status: "in_progress", todos: ["a", "b", "c"] });
    expect(items).toEqual([
      { text: "a", state: "done" },
      { text: "b", state: "active" },
      { text: "c", state: "pending" },
    ]);
  });

  it("marks every item done when status is completed", () => {
    const items = extractTodos("todoWrite", { todo: "c", status: "completed", todos: ["a", "b", "c"] });
    expect(items?.every((i) => i.state === "done")).toBe(true);
  });

  it("parses opencode's object-array todos with per-item status", () => {
    const items = extractTodos("todowrite", {
      todos: [
        { content: "Expand README", status: "completed", priority: "high" },
        { content: "Create CONTRIBUTING.md", status: "in_progress", priority: "medium" },
        { content: "Add docs/", status: "pending", priority: "low" },
      ],
    });
    expect(items).toEqual([
      { text: "Expand README", state: "done" },
      { text: "Create CONTRIBUTING.md", state: "active" },
      { text: "Add docs/", state: "pending" },
    ]);
  });

  it("handles a Claude TodoWrite with only todo + status", () => {
    const items = extractTodos("TodoWrite", { todo: "Write the spec", status: "in_progress" });
    expect(items).toEqual([{ text: "Write the spec", state: "active" }]);
  });

  it("returns undefined for a non-todo tool", () => {
    expect(extractTodos("Read", { file_path: "/a.ts" })).toBeUndefined();
  });
});

describe("parseTodoResult", () => {
  it("parses a markdown checkbox list", () => {
    const items = parseTodoResult("- [x] one\n- [ ] two\n* [X] three");
    expect(items).toEqual([
      { text: "one", state: "done" },
      { text: "two", state: "pending" },
      { text: "three", state: "done" },
    ]);
  });

  it("parses a JSON string array", () => {
    expect(parseTodoResult('["a", "b"]')).toEqual([
      { text: "a", state: "pending" },
      { text: "b", state: "pending" },
    ]);
  });
});
