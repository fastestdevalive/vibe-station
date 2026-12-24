import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewApiError } from "@/api/errors";
import { createMockApi } from "@/api/mock";
import { listResponse, makeThread } from "@/components/comments/testThreads";
import { useCommentStore } from "@/components/comments/data/useCommentStore";
import { useServerStore } from "@/hooks/useServerStore";
import { Composer } from "./Composer";

const attached = makeThread({
  messages: [{ id: "m1", author: "user", text: "note", state: "draft", attachedTo: "s1", createdAt: "x", updatedAt: "x" }],
});

function setup(props: Partial<Parameters<typeof Composer>[0]>) {
  const api = createMockApi();
  vi.spyOn(api, "listCommentThreads").mockResolvedValue(listResponse([attached]));
  render(<Composer api={api} sessionId="s1" onSend={vi.fn()} {...props} />);
}

beforeEach(() => {
  localStorage.clear();
  useCommentStore.getState().reset();
  useServerStore.setState({
    sessions: [{ id: "s1", worktreeId: "wt-1", projectId: "p1", name: "main", type: "agent", isMain: false, state: "idle", channel: "json" }],
    worktrees: [],
  } as never);
});

describe("composer with comments", () => {
  it("a refused send keeps the text and the comments, and says why", async () => {
    const onSend = vi.fn().mockRejectedValue(new ReviewApiError("x", 409, "comments_changed", { remaining: 2 }));
    setup({ onSend, initialText: "hello" });
    await screen.findByText("1 comment attached");
    fireEvent.click(screen.getByLabelText("Send message"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/changed/);
    expect(screen.getByLabelText("Message")).toHaveTextContent("hello");
    expect(screen.getByText("1 comment attached")).toBeInTheDocument();
  });

  it("comments alone can be scheduled", async () => {
    const onScheduleSend = vi.fn().mockResolvedValue(undefined);
    setup({ onScheduleSend });
    await screen.findByText("1 comment attached");
    fireEvent.click(screen.getByRole("button", { name: "Schedule send" }));
    const popover = await screen.findByRole("dialog", { name: "Schedule send" });
    fireEvent.click(within(popover).getByRole("button", { name: "Schedule" }));
    await waitFor(() => expect(onScheduleSend).toHaveBeenCalledWith("", [], expect.any(String), ["t1"]));
  });
});
