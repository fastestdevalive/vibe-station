import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewApiError } from "@/api/errors";
import { createMockApi, type MockApi } from "@/api/mock";
import type { Project, Session } from "@/api/types";
import { listResponse, makeThread } from "@/components/comments/testThreads";
import { useCommentStore } from "@/components/comments/data/useCommentStore";
import { useServerStore } from "@/hooks/useServerStore";
import { useGlobalDraftStore } from "@/store/globalDraftStore";
import { DraftComposer } from "./DraftComposer";

// Same stubs as DraftComposer.test.tsx, except the editor stub renders `topRight` (the comment rows).
vi.mock("../chat/SkillEditor", () => ({
  useSoftKeyboardVisible: () => false,
  SkillEditor: ({
    onChangeText,
    onSubmit,
    topRight,
  }: {
    onChangeText: (text: string, hasContent: boolean) => void;
    onSubmit: () => void;
    topRight?: ReactNode;
  }) => (
    <div data-testid="skill-editor-stub">
      {topRight}
      <input data-testid="prompt-input" onChange={(e) => onChangeText(e.target.value, e.target.value.trim().length > 0)} />
      <button data-testid="start-btn" onClick={onSubmit}>
        Start
      </button>
    </div>
  ),
}));
vi.mock("./ProjectCombobox", () => ({ ProjectCombobox: () => <div /> }));

const draft = (over: Partial<Session> = {}): Session =>
  ({
    id: "d1",
    worktreeId: "wt-1",
    projectId: "p1",
    modeId: "m1",
    type: "agent",
    isMain: false,
    state: "drafting",
    lifecycleState: "drafting",
    tmuxName: "t",
    channel: "json",
    createdAt: "2026-01-01T00:00:00Z",
    draftPrompt: "",
    draftConfig: { entryPoint: "tab", channel: "json", modeId: "m1" },
    ...over,
  }) as Session;

const attachedTo = (session: string) =>
  makeThread({ messages: [{ id: "m1", author: "user", text: "note", state: "draft", attachedTo: session, createdAt: "x", updatedAt: "x" }] });

let api: MockApi;
const onStarted = vi.fn();

function mount() {
  return render(
    <MemoryRouter initialEntries={["/draft/d1"]}>
      <DraftComposer api={api as never} draftSessionId="d1" onStarted={onStarted} onDiscard={() => {}} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  onStarted.mockReset();
  api = createMockApi() as MockApi;
  vi.spyOn(api, "listCommentThreads").mockResolvedValue(listResponse([attachedTo("d1")]));
  useGlobalDraftStore.setState({ draft: null });
  useCommentStore.getState().reset();
  useServerStore.setState({ projects: [], worktrees: [], sessions: [draft()], loaded: true });
});

describe("a draft with comments", () => {
  it("starts with an empty prompt, sending the thread ids", async () => {
    const start = vi.spyOn(api, "startDraft").mockResolvedValue({ ok: true, worktreeId: "wt-1" });
    mount();
    await screen.findByText("1 comment attached");
    fireEvent.click(screen.getByRole("button", { name: "Start agent" }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0]![1]).toMatchObject({ draftPrompt: "", threadIds: ["t1"] });
  });

  it("a non-git refusal offers git init, and the retry keeps the comments", async () => {
    useServerStore.setState({
      projects: [{ id: "p1", name: "p", path: "/tmp/p", prefix: "p", isGit: false, createdAt: "x" } as Project],
    });
    vi.spyOn(api, "gitInitProject").mockResolvedValue({ ok: true, isGit: true, defaultBranch: "main" });
    // What the client throws for a 422 on the start route.
    const start = vi
      .spyOn(api, "startDraft")
      .mockRejectedValueOnce(new ReviewApiError(JSON.stringify({ error: "NOT_GIT" }), 422, "NOT_GIT" as never))
      .mockResolvedValue({ ok: true, worktreeId: "wt-1" });
    mount();
    await screen.findByText("1 comment attached");
    fireEvent.click(screen.getByRole("button", { name: "Start agent" }));
    fireEvent.click(await screen.findByRole("button", { name: /Run git init and continue/i }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    expect(start.mock.calls[1]![1]).toMatchObject({ threadIds: ["t1"] });
  });

  it("a draft that leaves this worktree takes no comments with it", async () => {
    useServerStore.setState({ sessions: [draft({ draftConfig: { entryPoint: "direct", channel: "json", modeId: "m1" } })] });
    mount();
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    expect(screen.queryByText("1 comment attached")).toBeNull();
  });

  it("a refused start (comments changed) keeps the draft and says why", async () => {
    vi.spyOn(api, "startDraft").mockRejectedValue(new ReviewApiError("x", 409, "comments_changed", { remaining: 2 }));
    mount();
    await screen.findByText("1 comment attached");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start agent" }));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(/changed/);
    expect(onStarted).not.toHaveBeenCalled();
  });
});
