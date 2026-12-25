import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentThread, TextTarget } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { openReport } from "@/lib/openReport";
import { useCommentFocus } from "@/components/comments/data/commentFocus";
import { jumpToComment, surfaceName } from "@/components/comments/surface";
import { makeThread } from "@/components/comments/testThreads";
import "@/components/comments/text/textJump";
import "./pageSurfaceKind";

vi.mock("@/lib/openReport", () => ({ openReport: vi.fn() }));

const pageThread = (key: string): CommentThread => ({
  ...makeThread({ id: "p1", key }),
  target: { kind: "page", key },
});

describe("jumpToComment from a card", () => {
  const openBrowserUrl = useWorkspaceStore.getState().openBrowserUrl;
  afterEach(() => {
    useWorkspaceStore.setState({ openBrowserUrl, browserByContext: {} });
    useCommentFocus.getState().focus(null);
    vi.mocked(openReport).mockClear();
  });

  it("opens a dev page where a tab already is, and asks for the thread", () => {
    const open = vi.fn();
    const url = "http://localhost:5199/settings?tab=2";
    useWorkspaceStore.setState({
      openBrowserUrl: open,
      browserByContext: { tab: { entries: [{ url }], index: 0, load: 0 } },
    });
    jumpToComment(pageThread("http://localhost:5199/settings"));
    expect(open).toHaveBeenCalledWith(url, "wt-1");
    expect(openReport).not.toHaveBeenCalled();
    expect(useCommentFocus.getState().threadId).toBe("p1");
  });

  it("opens the rendered report for a spot on it and for text selected on it", () => {
    jumpToComment(pageThread("out/report.html"));
    const text: Partial<TextTarget> = { surface: "html", path: "out/report.html" };
    jumpToComment(makeThread({ id: "t9", target: text }));
    expect(vi.mocked(openReport).mock.calls).toEqual([
      ["wt-1", "out/report.html", "worktree"],
      ["wt-1", "out/report.html", "worktree"],
    ]);
    expect(useCommentFocus.getState().threadId).toBe("t9");
  });

  it("names a page by host and path, a report by its file", () => {
    expect(surfaceName(pageThread("http://localhost:5199/settings"))).toBe("localhost:5199/settings");
    expect(surfaceName(pageThread("out/report.html"))).toBe("report.html");
  });
});
