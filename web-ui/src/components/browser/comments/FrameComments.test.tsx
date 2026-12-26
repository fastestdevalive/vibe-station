import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCommentFocus } from "@/components/comments/data/commentFocus";
import { useCommentStore } from "@/components/comments/data/useCommentStore";
import { useCommentsListStore } from "@/components/comments/data/useCommentsListStore";
import { CommentsPanel } from "@/components/comments/list/CommentsPanel";
import { createMockApi } from "@/api/mock";
import { FrameComments } from "./FrameComments";
import { createPagePort, type PagePort } from "./pagePort";

const KEY = "http://localhost:5199/settings";
const element = { name: "Export data", role: "Button", selector: "#export" };

/** A page port whose requests are answered like the bridge would. */
function fakePage(): PagePort {
  const port: PagePort = createPagePort((message) => {
    const found = { rect: { x: 10, y: 10, width: 80, height: 20 }, element };
    const data = message.op === "hit" || message.op === "step" ? { hit: found } : message.op === "locate" ? { rects: [found.rect] } : {};
    queueMicrotask(() => port.receive({ type: "vst:page-result", requestId: message.requestId, ok: true, data }));
    return true;
  });
  return port;
}

function show(api: ReturnType<typeof createMockApi>, port: PagePort) {
  return render(
    <FrameComments
      api={api}
      scopeKind="worktree"
      scopeId="wt-1"
      pageKey={KEY}
      port={port}
      shortcut
      bar={(toggle) => <div className="cm-bar">{toggle}</div>}
    >
      <iframe data-page-frame="" title="Page" />
    </FrameComments>,
  );
}

function click(x: number, y: number) {
  const layer = screen.getByTestId("comment-layer").firstElementChild as HTMLElement;
  fireEvent.pointerDown(layer, { clientX: x, clientY: y, button: 0 });
  fireEvent.pointerUp(layer, { clientX: x, clientY: y, button: 0 });
}

describe("FrameComments", () => {
  beforeEach(() => {
    useCommentStore.getState().reset();
    useCommentsListStore.setState({ byScope: {} });
  });

  it("picking on the page saves a draft thread with a page target", async () => {
    const api = createMockApi();
    show(api, fakePage());
    render(<CommentsPanel api={api} scopeId="wt-1" scopeKind="worktree" />);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    click(20, 20);
    fireEvent.change(await screen.findByRole("textbox", { name: /New comment on/ }), { target: { value: "Move it" } });
    // The box can move the pick to the element around or inside it.
    expect(await screen.findByRole("button", { name: "Comment on the containing element" })).toBeEnabled();
    const add = screen.getByRole("button", { name: "Add comment" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);

    await screen.findByRole("button", { name: "Comment 1, open: Move it" });
    const [thread] = (await api.listCommentThreads("wt-1", "worktree", { key: KEY })).threads;
    expect(thread?.target).toMatchObject({ kind: "page", key: KEY, element });
    expect(thread?.messages[0]?.state).toBe("draft");

    // The count opens the comment list; its footer is the Send button.
    fireEvent.click(screen.getByRole("button", { name: /comment list|show comments/i }));
    expect(await screen.findByRole("button", { name: "Attach 1 to…" })).toBeInTheDocument();
  });

  it("drops the selection's Comment button once that selection is commented", async () => {
    const port = fakePage();
    render(
      <FrameComments
        api={createMockApi()}
        scopeKind="worktree"
        scopeId="wt-1"
        pageKey="report.html"
        pathKind="repo"
        port={port}
        shortcut
        bar={(toggle) => toggle}
      >
        <iframe data-page-frame="" title="Page" />
      </FrameComments>,
    );
    const select = () =>
      act(() =>
        port.receive({
          type: "vst:selection",
          quote: "Cold start",
          prefix: "",
          suffix: " time",
          occurrence: 0,
          rect: { x: 1, y: 1, width: 60, height: 16 },
          visible: true,
        }),
      );
    const button = () => document.querySelector<HTMLElement>(".frame-comments__select");
    select();
    fireEvent.click(button()!);
    fireEvent.change(await screen.findByRole("textbox", { name: /New comment on/ }), { target: { value: "Why" } });
    // The page reports its still-selected text while the box is open, and again on a scroll.
    select();
    const add = screen.getByRole("button", { name: "Add comment" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /New comment on/ })).toBeNull());
    expect(button()).toBeNull();
    select();
    expect(button()).toBeNull();
  });

  it("opens and scrolls to the thread a comment card asked for", async () => {
    const api = createMockApi();
    const created = await api.createCommentThread("wt-1", "worktree", {
      id: "asked",
      target: { kind: "page", key: KEY, element },
      text: "Move it",
    });
    useCommentFocus.getState().focus(created.id);
    const port = fakePage();
    const request = vi.spyOn(port, "request");
    show(api, port);

    expect(await screen.findByRole("dialog")).toHaveTextContent("Move it");
    await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "reveal" })));
    expect(useCommentFocus.getState().threadId).toBeNull();
  });

  it("scrolls to the asked thread again once the frame's size settles", async () => {
    let resized = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: () => void) {}
        observe(el: Element) {
          if (el.classList.contains("cm-stage")) resized = this.cb;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const api = createMockApi();
    const created = await api.createCommentThread("wt-1", "worktree", {
      id: "late",
      target: { kind: "page", key: KEY, element },
      text: "Move it",
    });
    useCommentFocus.getState().focus(created.id);
    const port = fakePage();
    const request = vi.spyOn(port, "request");
    const reveals = () => request.mock.calls.filter(([m]) => m.op === "reveal").length;
    show(api, port);
    await waitFor(() => expect(reveals()).toBe(1));
    act(() => resized());
    await waitFor(() => expect(reveals()).toBe(2));
    vi.unstubAllGlobals();
  });

  it("takes the page's Comment shortcut only while the user is in that frame", () => {
    const port = fakePage();
    show(createMockApi(), port);
    const button = screen.getByRole("button", { name: "Comment" });
    const press = () => act(() => port.receive({ type: "vst:comment-key" }));
    press();
    expect(button).toHaveAttribute("aria-pressed", "false");
    screen.getByTitle("Page").focus();
    press();
    expect(button).toHaveAttribute("aria-pressed", "true");
    screen.getByTitle("Page").focus();
    press();
    expect(button).toHaveAttribute("aria-pressed", "false");
  });

  it("stays usable when the daemon has no comment routes", async () => {
    const api = createMockApi();
    api.listCommentThreads = () => Promise.reject(new Error("404"));
    const port = fakePage();
    show(api, port);
    await act(async () => port.ready());
    expect(screen.getByRole("button", { name: "Comment" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
