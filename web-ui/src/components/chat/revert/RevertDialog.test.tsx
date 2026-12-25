import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { Composer } from "@/components/chat/Composer";
import { replaceComposer } from "../composerHandoff";
import { RevertDialog } from "./RevertDialog";
import { useRevertFlow, type RevertFlow } from "./useRevertFlow";

beforeEach(() => localStorage.clear());

const box = () => document.querySelector("[contenteditable]")!.textContent;

/** A chat with one turn, its composer and the dialog. */
function setup(sessionId: string) {
  const api = createMockApi();
  api.__test.pushChatEvent(sessionId, {
    id: "u1",
    sessionId,
    turnId: "t1",
    logSeq: 1,
    ts: "2026-01-01T10:00:00Z",
    provider: "claude",
    kind: "user",
    text: "make it faster",
  });
  const flow: { current?: RevertFlow } = {};
  function Chat() {
    flow.current = useRevertFlow(api, sessionId);
    return (
      <>
        <Composer api={api} sessionId={sessionId} onSend={vi.fn()} initialText="my draft" />
        <RevertDialog api={api} flow={flow.current} busy={false} />
      </>
    );
  }
  render(<Chat />);
  return { api, flow: () => flow.current! };
}

const button = (name: string) => screen.getByRole("button", { name });
const tick = (path: string) => screen.getByRole("checkbox", { name: `Revert ${path}` });

describe("Revert dialog", () => {
  it("reverts the ticked files, keeps the draft, and fills the composer", async () => {
    const user = userEvent.setup();
    const { api, flow } = setup("rv-1");
    const revert = vi.spyOn(api, "revertSession");
    act(() => flow().openRevert("t1"));
    expect(await screen.findByText(/draft in the composer will be replaced/)).toBeTruthy();
    await user.click(tick("src/app.ts"));
    await user.click(button("Revert"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(revert).toHaveBeenCalledWith("rv-1", {
      turnId: "t1",
      files: [
        { path: "src/config.ts", verdict: "keeps_others" },
        { path: "assets/logo.png", verdict: "clean" },
      ],
      replacedDraft: { text: "my draft", attachments: [] },
    });
    await waitFor(() => expect(box()).toBe("make it faster"));
  });

  it("stays open with the new list when the files changed", async () => {
    const user = userEvent.setup();
    const { api, flow } = setup("rv-2");
    api.__test.changePlanOnNextRevert();
    act(() => flow().openRevert("t1"));
    await screen.findByText("3 of 5 files");
    await user.click(button("Revert"));
    expect(await screen.findByText("Files changed. Check the list again.")).toBeTruthy();
    expect((tick("src/app.ts") as HTMLInputElement).checked).toBe(false);
    expect(box()).toBe("my draft");
  });

  it("restores the replaced draft on Undo only over the unchanged message", async () => {
    const user = userEvent.setup();
    for (const edited of [false, true]) {
      const id = `rv-undo-${edited}`;
      const { api, flow } = setup(id);
      act(() => flow().openRevert("t1"));
      await screen.findByText("3 of 5 files");
      await user.click(button("Revert"));
      await waitFor(() => expect(box()).toBe("make it faster"));
      if (edited) act(() => replaceComposer(api, id, { text: "make it much faster", attachments: [] }));
      act(() => flow().openUndo());
      await user.click(await screen.findByRole("button", { name: "Undo revert" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(box()).toBe(edited ? "make it much faster" : "my draft"));
      document.body.innerHTML = "";
    }
  });
});
