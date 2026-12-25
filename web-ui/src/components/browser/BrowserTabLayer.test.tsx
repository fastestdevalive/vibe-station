import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { createMockApi } from "@/api/mock";
import { useWorkspaceStore } from "@/hooks/useStore";
import { TabContent } from "@/components/layout/TabContent";
import { browserTab, fileTab } from "@/lib/baseLayout";
import { useBrowserLayerStore } from "@/store/browserLayerStore";
import { BrowserTabLayer, type PageTabPlacement } from "./BrowserTabLayer";
import type { ReportTab } from "./reportTab";

const CHECKOUT = { kind: "worktree", id: "wt-1" } as const;
const first = browserTab(CHECKOUT, { url: "http://localhost:3000/a" });
const second = browserTab(CHECKOUT, { url: "http://localhost:3001/b" });
const page = (tab: PageTabPlacement["tab"] = first, groupId = "g1", shown = true): PageTabPlacement => ({ tab, groupId, shown, focused: true, full: false });

function setup(pages: PageTabPlacement[], api = createMockApi()) {
  const boxRef = createRef<HTMLDivElement>();
  const ui = (next: PageTabPlacement[]) => (
    <div ref={boxRef}>
      <BrowserTabLayer
        api={api}
        boxRef={boxRef}
        pages={next}
        renderReport={(tab) => <TabContent api={api} base={{ ...CHECKOUT, dir: "" }} tab={tab} />}
        onFocusGroup={vi.fn()}
        onUrl={vi.fn()}
        onKeepOpen={vi.fn()}
      />
    </div>
  );
  const view = render(ui(pages));
  const frame = (tabId: string) => view.container.querySelector(`[data-browser-tab="${tabId}"] iframe`);
  return { api, frame, show: (next: PageTabPlacement[]) => view.rerender(ui(next)) };
}

describe("BrowserTabLayer", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ browserByContext: {} });
    useBrowserLayerStore.setState({ requested: [], bodies: {}, framed: [] });
  });

  // jsdom cannot reload an iframe on a move; a real-browser check covers that. This pins the node's identity.
  it("keeps a page's iframe element through a tab move, a split and being hidden", async () => {
    const { frame, show } = setup([page()]);
    await waitFor(() => expect(frame(first.id)).not.toBeNull());
    const node = frame(first.id);
    show([page(second, "g1"), page(first, "g2")]);
    await waitFor(() => expect(frame(second.id)).not.toBeNull());
    expect(frame(first.id)).toBe(node);
    show([page(second, "g1"), page(first, "g1", false)]);
    expect(frame(first.id)).toBe(node);
  });

  it("keeps a rendered report's frame mounted behind another tab", async () => {
    const report = fileTab(CHECKOUT, "report.html") as ReportTab;
    const { frame, show } = setup([page(report)]);
    await waitFor(() => expect(frame(report.id)).not.toBeNull());
    const node = frame(report.id);
    show([page(report, "g1", false), page(first)]);
    await waitFor(() => expect(frame(first.id)).not.toBeNull());
    expect(frame(report.id)).toBe(node);
    expect(node!.closest("[data-browser-tab]")).toHaveAttribute("data-hidden");
    show([page(report), page(first, "g1", false)]);
    expect(frame(report.id)).toBe(node);
  });

  it("loads a report asked for behind another tab", async () => {
    const report = fileTab(CHECKOUT, "report.html") as ReportTab;
    useBrowserLayerStore.getState().requestLoad(report.id);
    const { frame } = setup([page(report, "g1", false), page(first)]);
    await waitFor(() => expect(frame(report.id)).not.toBeNull());
  });

  it("loads a page opened behind another tab, which takes agent commands", async () => {
    const { api, frame, show } = setup([]);
    const focus = vi.spyOn(api, "browserPaneFocus");
    const report = vi.spyOn(api, "reportBrowserCommandResult");
    act(() => {
      useWorkspaceStore.getState().updateBrowserNav(first.id, () => ({
        entries: [{ url: "http://localhost:3000/a" }],
        index: 0,
        load: 1,
        opened: 1,
      }));
      useBrowserLayerStore.getState().requestLoad(first.id);
    });
    show([page(first, "g1", false)]);
    await waitFor(() => expect(frame(first.id)).not.toBeNull());
    await waitFor(() => expect(focus.mock.calls.some((c) => c[3] === true)).toBe(true));
    const targetId = (await api.listBrowserTargets()).targets[0]!.targetId;
    act(() => {
      api.__test.emit({ type: "browser:command", requestId: "r1", targetId, command: { type: "url" }, args: {} });
    });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ requestId: "r1", ok: true }));
  });
});
