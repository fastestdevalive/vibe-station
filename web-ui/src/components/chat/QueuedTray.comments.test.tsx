import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { QueuedTray, type QueuedTrayProps, type QueuedTrayRow } from "./QueuedTray";

function renderTray(rows: QueuedTrayRow[]) {
  const props: QueuedTrayProps = {
    api: createMockApi(),
    sessionId: "s1",
    rows,
    onEdit: vi.fn(),
    onSendNow: vi.fn(),
    onCancel: vi.fn(),
    onSave: vi.fn(() => Promise.resolve()),
    onDiscard: vi.fn(),
    onSalvage: vi.fn(),
  };
  const utils = render(<QueuedTray {...props} />);
  const head = utils.container.querySelector<HTMLButtonElement>("button.chat-dock-row__button");
  if (head) fireEvent.click(head);
  return { props, ...utils };
}

const editing = (message: string): QueuedTrayRow => ({
  turnId: "t1",
  text: message,
  status: "editing",
  commentCount: 2,
  draft: { message, attachments: [], commentCount: 2 },
});

describe("queued turns with comments", () => {
  it("a comments-only turn says how many comments it carries, not '(attachments only)'", () => {
    renderTray([{ turnId: "t1", text: "", status: "queued", commentCount: 1 }]);
    expect(screen.queryByText("(attachments only)")).toBeNull();
    expect(screen.getByRole("listitem", { name: "Queued message: 1 comment" })).toBeInTheDocument();
  });

  it("saving an edit keeps the comments by default, even with an empty message", async () => {
    const { props } = renderTray([editing("")]);
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(props.onSave).toHaveBeenCalledWith("t1", "", []));
  });

  it("Detach then Save sends keepComments: false; Keep undoes the detach", async () => {
    const { props } = renderTray([editing("msg")]);
    fireEvent.click(screen.getByRole("button", { name: "Detach comments" }));
    expect(screen.getByText("2 comments return to drafts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep comments" }));
    fireEvent.click(screen.getByRole("button", { name: "Detach comments" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(props.onSave).toHaveBeenCalledWith("t1", "msg", [], false));
  });
});
