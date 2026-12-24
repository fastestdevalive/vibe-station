import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { CommentsRailBadge } from "./CommentsRailBadge";
import { listResponse, makeThread } from "./testThreads";
import { useCommentStore } from "./data/useCommentStore";

describe("CommentsRailBadge", () => {
  beforeEach(() => useCommentStore.getState().reset());

  it("nothing at 0, the count after, capped at 99+", () => {
    render(<CommentsRailBadge scopeId="wt-1" />);
    expect(document.querySelector(".comment-rail-badge")).toBeNull();
    const seed = (n: number) =>
      act(() =>
        useCommentStore.getState().replace("wt-1", "worktree", listResponse(Array.from({ length: n }, (_, i) => makeThread({ id: `x${i}`, number: i + 1 })))),
      );
    seed(2);
    expect(screen.getByLabelText("2 comments")).toHaveTextContent("2");
    seed(120);
    expect(screen.getByLabelText("120 comments")).toHaveTextContent("99+");
  });
});
