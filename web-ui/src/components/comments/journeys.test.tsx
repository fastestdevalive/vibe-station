import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { CommentTarget, NormalizedEvent } from "@/api/types";
import { Composer } from "@/components/chat/Composer";
import { MessageList } from "@/components/chat/MessageList";
import { TextMessage } from "@/components/chat/TextMessage";
import { FilePreviewPane } from "@/components/layout/FilePreviewPane";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { jumpToComment } from "./data/commentJump";
import { useTurnJumpStore } from "./data/turnJump";
import { leftOpen, useUnfinishedStore } from "./data/unfinished";
import { useCommentStore } from "./data/useCommentStore";
import { useCommentsSync } from "./data/useCommentsSync";
import { useCommentsListStore } from "./data/useCommentsListStore";
import { CommentsPanel } from "./list/CommentsPanel";

type Api = ReturnType<typeof createMockApi>;

beforeEach(() => {
  localStorage.clear();
  useCommentStore.getState().reset();
  useUnfinishedStore.setState({ items: [] });
  useCommentsListStore.setState({ byScope: {} });
  useWorkspaceStore.setState({
    activeWorktreeId: "wt-1",
    activeSessionId: "sess-main",
    sessionStates: {},
    activeFilePath: "src/App.tsx",
    diffScopeByWorktree: { "wt-1": "local" },
    pendingLineTarget: null,
    peekFile: null,
  } as never);
});

const threads = () => useCommentStore.getState().byScope["wt-1"]?.threads ?? [];
const draftsOf = () => threads().flatMap((t) => t.messages);

function Screen({ api, onSend }: { api: Api; onSend: Parameters<typeof Composer>[0]["onSend"] }) {
  useCommentsSync(api);
  return (
    <>
      <FilePreviewPane api={api} worktreeId="wt-1" />
      <Composer api={api} sessionId="sess-main" onSend={onSend} />
      <CommentsPanel api={api} scopeId="wt-1" scopeKind="worktree" />
    </>
  );
}

/**
 * Mount the diff and the composer, and comment on the added line.
 * `queued` sends as Ctrl/Cmd+Enter does, so a busy agent doesn't get steered.
 */
async function commentOnDiff(state: "idle" | "working", queued = false) {
  // The mock's main agent is a Rich Chat one here.
  const sessions = await createMockApi().listSessions();
  Object.assign(sessions.find((s) => s.id === "sess-main")!, { channel: "json", state });
  const api = createMockApi({ sessions });
  useServerStore.setState({ sessions: await api.listSessions(), worktrees: await api.listWorktrees() } as never);
  const sent: string[] = [];
  render(
    <Screen
      api={api}
      onSend={async (message, attachmentIds, queue, threadIds) => {
        const res = await api.sendChat("sess-main", message, attachmentIds, queue || queued, undefined, threadIds);
        sent.push(res.turnId);
      }}
    />,
  );
  await waitFor(() => expect(document.querySelectorAll(".diff-line").length).toBeGreaterThan(0));
  await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
  const added = document.querySelector('.diff-line[data-line="2"]')!;
  fireEvent.click(added.querySelector("[data-comment-plus]")!);
  const box = await screen.findByRole("dialog", { name: "New comment" });
  fireEvent.change(within(box).getByRole("textbox"), { target: { value: "use a constant" } });
  fireEvent.click(within(box).getByRole("button", { name: "Add comment" }));
  await waitFor(() => expect(threads()).toHaveLength(1));
  // It is attached to the agent as soon as it is added.
  expect(draftsOf()[0]).toMatchObject({ state: "draft", attachedTo: "sess-main" });
  await screen.findByText("1 comment attached");
  return { api, sent };
}

const pressSend = async () => {
  fireEvent.click(document.querySelector(".chat-composer__send")!);
};

describe("comment journeys", () => {
  it("1: comment on a diff line, send it with the next message, it stays as sent and the chat shows it", async () => {
    const { api, sent } = await commentOnDiff("idle");
    const events: NormalizedEvent[] = [];
    const push = api.__test.pushChatEvent;
    api.__test.pushChatEvent = (id, ev) => {
      events.push(ev);
      push(id, ev);
    };
    await act(pressSend);
    await waitFor(() => expect(draftsOf()[0]!.state).toBe("sent"));
    expect(draftsOf()[0]!.turnId).toBe(sent[0]);
    expect(threads()).toHaveLength(1);
    expect(screen.queryByText("1 comment attached")).toBeNull();

    // The list keeps the row.
    fireEvent.click(screen.getByRole("button", { name: /Show the comment list/ }));
    expect(within(screen.getByRole("region", { name: "Comments" })).getByText("use a constant")).toBeInTheDocument();

    const user = events.find((e) => e.kind === "user")!;
    const { container } = render(<TextMessage role="user" text="" api={api} sessionId="sess-main" turnId={user.turnId} comments={user.comments} />);
    expect(container.querySelector(".cm-sent")).toHaveTextContent("use a constant");
  });

  it("the tab counts this file's comments, the list holds every file's and a row opens its file", async () => {
    const { api } = await commentOnDiff("idle");
    await act(async () => {
      const t = await api.createCommentThread("wt-1", "worktree", {
        id: "elsewhere",
        target: { ...(threads()[0]!.target as Extract<CommentTarget, { kind: "text" }>), path: "README.md", surface: "markdown" },
        text: "about the readme",
      });
      useCommentStore.getState().upsertThread(t);
    });
    fireEvent.click(screen.getByRole("button", { name: "Show the comment list, 1 open" }));
    const list = screen.getByRole("region", { name: "Comments" });
    expect(within(list).getByText("use a constant")).toBeInTheDocument();
    expect(within(list).getByText("about the readme")).toBeInTheDocument();
    expect(await within(list).findByRole("button", { name: /^Send 2 to/ })).toBeInTheDocument();

    fireEvent.click(within(list).getByText("about the readme"));
    expect(useWorkspaceStore.getState().activeFilePath).toBe("README.md");
  });

  it("3: queued behind a busy agent the row is sending; Cancel and an edit that detaches give the draft back", async () => {
    const { api, sent } = await commentOnDiff("working", true);
    await act(pressSend);
    await waitFor(() => expect(draftsOf()[0]!.state).toBe("sending"));
    fireEvent.click(screen.getByRole("button", { name: /Show the comment list/ }));
    const list = screen.getByRole("region", { name: "Comments" });
    expect(list.querySelector(".cmp-row--sending")).not.toBeNull();

    await act(() => api.cancelQueuedTurn("sess-main", sent[0]!));
    await waitFor(() => expect(draftsOf()[0]).toMatchObject({ state: "draft", attachedTo: "sess-main" }));

    await act(pressSend);
    await waitFor(() => expect(draftsOf()[0]!.state).toBe("sending"));
    await act(async () => void (await api.resubmitQueuedTurn("sess-main", sent[1]!, { edited: true, message: "x", keepComments: false })));
    await waitFor(() => expect(draftsOf()[0]!.state).toBe("draft"));
    expect(threads()).toHaveLength(1);
  });
  it("2: the agent replies, the turn shows one card, the pin says replied; an answer is a draft and a note resolves it", async () => {
    const { api, sent } = await commentOnDiff("idle");
    await act(pressSend);
    await waitFor(() => expect(draftsOf()[0]!.state).toBe("sent"));
    const thread = threads()[0]!.id;
    const turnId = sent[0]!;
    act(() => api.__test.agentReply(thread, "sess-main", "which constant?", { turnId }));
    await waitFor(() => expect(document.querySelector(".comment-pin .cm-pn--replied")).not.toBeNull());

    const base = { id: "e1", sessionId: "sess-main", ts: "2026-01-01T00:00:00.000Z", turnId };
    render(
      <MessageList
        api={api}
        sessionId="sess-main"
        pending={[]}
        events={[{ ...base, kind: "text", role: "assistant", text: "Looking." } as unknown as NormalizedEvent]}
      />,
    );
    const card = await screen.findByRole("region", { name: "Replies to 1 comment" });
    expect(card).toHaveTextContent("which constant?");
    fireEvent.click(within(card).getByRole("button", { name: "Reply" }));
    fireEvent.change(within(card).getByRole("textbox"), { target: { value: "MAX_ROWS" } });
    fireEvent.click(within(card).getByRole("button", { name: "Add reply" }));
    await waitFor(() => expect(draftsOf().at(-1)).toMatchObject({ state: "draft", text: "MAX_ROWS", attachedTo: "sess-main" }));
    expect(card).toHaveTextContent("Your reply is not sent yet");

    await screen.findByText("1 reply attached");
    await act(pressSend);
    await waitFor(() => expect(draftsOf().at(-1)!.state).toBe("sent"));
    act(() => api.__test.agentReply(thread, "sess-main", "done", { turnId, resolve: true }));
    await waitFor(() => expect(card).toHaveTextContent("Resolved"));
    expect(document.querySelector(".comment-pin")).toBeNull();
  });

  it("8: a sent comment reads working, then answered in chat, until the agent replies on it", async () => {
    const { api, sent } = await commentOnDiff("idle");
    await act(pressSend);
    await waitFor(() => expect(draftsOf()[0]!.state).toBe("sent"));
    // The workspace list shows no turn status; the open comment does.
    fireEvent.click(document.querySelector<HTMLElement>(".comment-pin button, button.comment-pin, .comment-pin")!);
    const card = await screen.findByRole("article", { name: /^Comment 1/ });
    expect(card).not.toHaveTextContent("Agent working");

    act(() => api.__test.setCommentTurn("sess-main", sent[0]!, { state: "running", seq: 1 }));
    await waitFor(() => expect(card).toHaveTextContent("Agent working"));
    act(() => api.__test.setCommentTurn("sess-main", sent[0]!, { state: "answered", seq: 1 }));
    fireEvent.click(await within(card).findByRole("button", { name: "Answered in chat" }));
    expect(useTurnJumpStore.getState().request).toMatchObject({ sessionId: "sess-main", turnId: sent[0] });

    act(() => api.__test.agentReply(threads()[0]!.id, "sess-main", "done", { turnId: sent[0]! }));
    await waitFor(() => expect(card).not.toHaveTextContent("Answered in chat"));
  });

  it("4: a send to a busy agent steers like any message: the comments are sent at once", async () => {
    await commentOnDiff("working");
    await act(pressSend);
    await waitFor(() => expect(draftsOf()[0]!.state).toBe("sent"));
  });

  it("a commit's diff takes no comments", async () => {
    const api = createMockApi();
    render(<FilePreviewPane api={api} worktreeId="wt-1" controlled={{ path: "src/App.tsx", scope: "commit", commitSha: "abc" }} />);
    await waitFor(() => expect(document.querySelectorAll(".diff-line").length).toBeGreaterThan(0));
    expect(document.querySelector("[data-comment-plus]")).toBeNull();
    expect(screen.queryByRole("button", { name: /comment list/ })).toBeNull();
  });

  /** The diff alone, with the box open on the added line. */
  async function openBoxOnDiff(api: Api) {
    useServerStore.setState({ sessions: await api.listSessions(), worktrees: await api.listWorktrees() } as never);
    const view = render(<Screen api={api} onSend={async () => {}} />);
    await waitFor(() => expect(document.querySelectorAll(".diff-line").length).toBeGreaterThan(0));
    await waitFor(() => expect(useCommentStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    fireEvent.click(document.querySelector('.diff-line[data-line="2"] [data-comment-plus]')!);
    return { view, box: await screen.findByRole("dialog", { name: "New comment" }) };
  }

  it("5: an add whose answer was lost is retried with the text as it is now", async () => {
    const api = createMockApi();
    const create = api.createCommentThread.bind(api);
    vi.spyOn(api, "createCommentThread").mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new TypeError("lost");
    });
    const { box } = await openBoxOnDiff(api);
    const add = () => fireEvent.click(within(box).getByRole("button", { name: "Add comment" }));
    fireEvent.change(within(box).getByRole("textbox"), { target: { value: "first" } });
    add();
    await within(box).findByRole("status");
    fireEvent.change(within(box).getByRole("textbox"), { target: { value: "second" } });
    await waitFor(() => expect(within(box).getByRole("button", { name: "Add comment" })).toBeEnabled());
    add();
    await waitFor(() => expect(draftsOf().map((m) => m.text)).toEqual(["second"]));
    expect(threads()).toHaveLength(1);
  });

  it("6: unfinished text survives a reload and can be continued", async () => {
    const api = createMockApi();
    const { view, box } = await openBoxOnDiff(api);
    fireEvent.change(within(box).getByRole("textbox"), { target: { value: "half typed" } });
    view.unmount();
    // A reload: the store module starts again and reads what this browser kept.
    vi.resetModules();
    const reloaded = (await import("./data/unfinished")).useUnfinishedStore.getState().items;
    useUnfinishedStore.setState({ items: reloaded });
    leftOpen.clear();

    render(<Screen api={api} onSend={async () => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /Show the comment list/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Unfinished comment on .*Continue writing\.$/ }));
    const reopened = await screen.findByRole("dialog", { name: "New comment" });
    expect(within(reopened).getByRole("textbox")).toHaveValue("half typed");
  });

  it("7: jumping to a comment inside a collapsed diff hunk expands it", async () => {
    await commentOnDiff("idle");
    fireEvent.click(screen.getAllByLabelText("Collapse hunk")[0]!);
    await waitFor(() => expect(document.querySelector('.diff-line[data-line="2"]')).toBeNull());
    act(() => jumpToComment(threads()[0]!));
    await waitFor(() => expect(document.querySelector('.diff-line[data-line="2"]')).not.toBeNull());
  });
});
