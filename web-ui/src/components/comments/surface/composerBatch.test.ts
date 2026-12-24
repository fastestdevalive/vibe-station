import { describe, expect, it } from "vitest";
import type { CommentThread } from "@/api/types";
import { composerBatch } from "./composerBatch";

const thread = (number: number, attachedTo?: string) =>
  ({ number, messages: [{ id: `m${number}`, state: "draft", attachedTo }] }) as unknown as CommentThread;

describe("composerBatch", () => {
  it("offers detached drafts for Attach unless the drafts are attached to another agent", () => {
    const threads = [thread(1, "a"), thread(2)];
    expect(composerBatch(threads, "a")).toMatchObject({ attached: [{ thread: { number: 1 } }], loose: [{ thread: { number: 2 } }] });
    expect(composerBatch(threads, "b")).toEqual({ attached: [], loose: [] });
    expect(composerBatch([thread(2)], "b").loose).toHaveLength(1);
  });
});
