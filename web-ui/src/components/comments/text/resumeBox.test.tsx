import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { createMockApi } from "@/api/mock";
import { FilePreviewPane } from "@/components/layout/FilePreviewPane";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useCommentFocus } from "../data/commentFocus";
import { useUnfinishedStore } from "../data/unfinished";
import { useCommentStore } from "../data/useCommentStore";
import { useCommentsListStore } from "../data/useCommentsListStore";
import { CommentsPanel } from "../list/CommentsPanel";

beforeEach(() => {
  localStorage.clear();
  useCommentStore.getState().reset();
  useCommentsListStore.setState({ byScope: {} });
  useCommentFocus.setState({ threadId: null, unfinishedId: null });
  useUnfinishedStore.setState({
    items: [
      {
        id: "u-1",
        scopeId: "wt-1",
        key: "src/other.ts",
        target: { kind: "text", surface: "file", path: "src/other.ts", pathKind: "repo", lines: { start: 1, end: 1 }, quote: "x", prefix: "", suffix: "", occurrence: 0 },
        text: "half a thought",
      },
    ],
  });
  useWorkspaceStore.setState({ activeWorktreeId: "wt-1", activeFilePath: "src/App.tsx", diffScopeByWorktree: { "wt-1": "local" }, pendingLineTarget: null, peekFile: null } as never);
});

const api = createMockApi();

/** Keyed by file, as a split's tabs are: another file is another preview. */
function Tabs() {
  const path = useWorkspaceStore((s) => s.activeFilePath);
  return (
    <>
      <FilePreviewPane key={path} api={api} worktreeId="wt-1" />
      <CommentsPanel api={api} scopeId="wt-1" scopeKind="worktree" />
    </>
  );
}

const boxText = async () => (within(await screen.findByRole("dialog", { name: "New comment" })).getByRole("textbox") as HTMLTextAreaElement).value;

describe("Not finished", () => {
  it("is continued from its own file's list, and keeps its box while that file is off screen", async () => {
    useWorkspaceStore.setState({ activeFilePath: "src/other.ts" } as never);
    render(<Tabs />);
    fireEvent.click(await screen.findByRole("button", { name: /Show the comment list/ }));
    fireEvent.click(screen.getByRole("button", { name: /Unfinished comment/ }));
    expect(await boxText()).toBe("half a thought");

    useWorkspaceStore.setState({ activeFilePath: "src/App.tsx" } as never);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New comment" })).toBeNull());
    useWorkspaceStore.setState({ activeFilePath: "src/other.ts" } as never);
    expect(await boxText()).toBe("half a thought");
  });
});
