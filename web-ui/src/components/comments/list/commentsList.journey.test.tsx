import { installCommentCover } from "../data/commentJump";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { ApiError } from "@/api/errors";
import type { CommentTarget } from "@/api/types";
import { FilePreviewPane } from "@/components/layout/FilePreviewPane";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useUnfinishedStore } from "../data/unfinished";
import { useCommentsListStore } from "../data/useCommentsListStore";
import { useCommentStore } from "../data/useCommentStore";
import { useCommentsSync } from "../data/useCommentsSync";
import { CommentsPanel } from "./CommentsPanel";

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
    diffScopeByWorktree: { "wt-1": "none" },
    pendingLineTarget: null,
    peekFile: null,
  } as never);
});

function Screen({ api }: { api: Api }) {
  useCommentsSync(api);
  return (
    <>
      <FilePreviewPane api={api} worktreeId="wt-1" />
      <CommentsPanel api={api} scopeId="wt-1" scopeKind="worktree" />
    </>
  );
}

/** A mock whose main agent is an idle Rich Chat one. */
async function richApi() {
  const sessions = await createMockApi().listSessions();
  Object.assign(sessions.find((s) => s.id === "sess-main")!, { channel: "json", state: "idle" });
  const api = createMockApi({ sessions });
  useServerStore.setState({ sessions: await api.listSessions(), worktrees: await api.listWorktrees() } as never);
  return api;
}

const onFile = (path: string): CommentTarget => ({
  kind: "text",
  surface: "file",
  path,
  pathKind: "repo",
  lines: { start: 1, end: 1 },
  quote: "x",
  prefix: "",
  suffix: "",
  occurrence: 0,
});
const comment = (api: Api, id: string, target: CommentTarget, text: string) =>
  api.createCommentThread("wt-1", "worktree", { id, target, text });

const thread = (id: string) => useCommentStore.getState().byScope["wt-1"]!.threads.find((t) => t.id === id)!;
const list = () => screen.getByRole("region", { name: "Comments" });
const row = (id: string) => within(list().querySelector<HTMLElement>(`[data-row-id="${id}"]`)!);

describe("comment list journeys", () => {
  it("comments on two files and a diff, unticks one, sends, opens a row and resolves it", async () => {
    const api = await richApi();
    await comment(api, "a", onFile("src/App.tsx"), "rename this");
    await comment(api, "b", onFile("src/util.ts"), "add a test");
    await comment(
      api,
      "c",
      { ...onFile("src/App.tsx"), surface: "diff", diff: { scope: "local", side: "new", baseSha: "abc123", new: { start: 2, end: 2 } }, lines: { start: 2, end: 2 } } as CommentTarget,
      "use a constant",
    );
    render(<Screen api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comments 3 open · 3 not sent" }));

    const tick = () => within(list()).getByRole("checkbox", { name: `Send comment ${thread("b").number}` });
    await waitFor(() => expect(tick()).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(tick());
    await waitFor(() => expect(row("b").getByText("Not attached")).toBeInTheDocument());

    const send = await within(list()).findByRole("button", { name: /^Send 2 to/ });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect([thread("a"), thread("c")].map((t) => t.messages[0]!.state)).toEqual(["sent", "sent"]));
    expect(thread("b").messages[0]!.state).toBe("draft");
    await waitFor(() => expect(row("a").getByText(/^Sent to /)).toBeInTheDocument());

    fireEvent.click(row("c").getByRole("button", { name: /^Comment / }));
    expect(useWorkspaceStore.getState().diffScopeByWorktree["wt-1"]).toBe("local");
    await screen.findByText("use a constant", { selector: "[data-comment-card] *" });

    await act(async () => void fireEvent.click(row("c").getByRole("button", { name: "Resolve" })));
    await waitFor(() => expect(thread("c").resolvedAt).toBeTruthy());
  });

  it("opens the thread of a deleted file docked under its tab, where it can be resolved", async () => {
    const api = await richApi();
    const getFile = api.getFile.bind(api);
    vi.spyOn(api, "getFile").mockImplementation(async (wt, path, scope) => {
      if (path.endsWith("gone.ts")) throw new ApiError("not found", 404);
      return getFile(wt, path, scope);
    });
    await comment(api, "g", onFile("src/gone.ts"), "why is this here?");
    await api.sendChat("sess-main", "", undefined, undefined, undefined, ["g"]);
    render(<Screen api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comments 1 open" }));

    fireEvent.click(row("g").getByRole("button", { name: /^Comment / }));
    await screen.findByText("File not found");
    const box = await screen.findByRole("dialog", { name: `Comment ${thread("g").number}` });
    fireEvent.click(within(box).getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(thread("g").resolvedAt).toBeTruthy());
  });
});

it("a covering list closes when something is opened under it, even the file already shown", () => {
  const uninstall = installCommentCover();
  useCommentsListStore.getState().patch("wt-1", { open: true, covering: true });
  act(() => useWorkspaceStore.getState().setActiveFile("src/App.tsx"));
  expect(useCommentsListStore.getState().byScope["wt-1"]?.open).toBe(false);
  uninstall();
});
