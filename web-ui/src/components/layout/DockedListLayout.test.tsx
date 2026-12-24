import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockedListLayout, desktopListWidth } from "./DockedListLayout";
import { DEFAULT_WORKTREE_LAYOUT, useWorkspaceStore } from "@/hooks/useStore";

const mobile = vi.hoisted(() => ({ on: false }));
vi.mock("@/hooks/useIsMobile", () => ({ useIsMobile: () => mobile.on, MOBILE_QUERY: "(max-width: 768px)" }));

function mockPaneRect(width: number, height = 400) {
  return vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
  );
}

function renderLayout() {
  return render(
    <DockedListLayout wt="wt-1" open topbar={<span>bar</span>} list={<span>list</span>} handleLabel="files">
      <span>content</span>
    </DockedListLayout>,
  );
}

describe("desktopListWidth (W1-02)", () => {
  it("keeps the wanted width when the pane has room", () => {
    expect(desktopListWidth(240, 800)).toBe(240);
  });
  it("caps the list so the content keeps its minimum", () => {
    expect(desktopListWidth(240, 250)).toBe(130);
  });
  it("never goes below a usable list width", () => {
    expect(desktopListWidth(240, 150)).toBe(120);
  });
});

describe("DockedListLayout on a narrow desktop pane (W1-02)", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      layoutByWorktree: { "wt-1": { ...DEFAULT_WORKTREE_LAYOUT, masterDetailVertical: false } },
      filesLeftPaneWidthByWorktree: { "wt-1": 420 },
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("a 250px pane gives the list at most 130px; the handle stays inside the pane", () => {
    mockPaneRect(250);
    const { container } = renderLayout();
    const pane = container.querySelector(".files-panel") as HTMLElement;
    expect(pane.style.getPropertyValue("--list-pane-w")).toBe("130px");
    const handle = screen.getByRole("separator", { name: "Resize files side panel" });
    expect(Number(handle.getAttribute("aria-valuenow"))).toBeLessThanOrEqual(130);
    // The content column is padded by the (capped) list width, leaving it >= 120px.
    expect(250 - Number(handle.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(120);
  });

  it("a roomy pane keeps the stored width (above the 360 floor)", () => {
    mockPaneRect(1000);
    const { container } = renderLayout();
    const pane = container.querySelector(".files-panel") as HTMLElement;
    expect(pane.style.getPropertyValue("--list-pane-w")).toBe("420px");
  });
});

describe("DockedListLayout sizeKey", () => {
  beforeEach(() => {
    mobile.on = false;
    useWorkspaceStore.setState({
      layoutByWorktree: { "wt-1": { ...DEFAULT_WORKTREE_LAYOUT, masterDetailVertical: false } },
      filesLeftPaneWidthByWorktree: {},
      filesLeftPaneHeightByWorktree: {},
      listSizeByContext: {},
    });
  });
  afterEach(() => vi.restoreAllMocks());

  function renderKeyed(sizeKey?: string, vertical = false) {
    useWorkspaceStore.setState({
      layoutByWorktree: { "wt-1": { ...DEFAULT_WORKTREE_LAYOUT, masterDetailVertical: vertical } },
    });
    return render(
      <DockedListLayout
        wt="wt-1"
        open
        topbar={<span>bar</span>}
        list={<span>list</span>}
        handleLabel="commits"
        sizeKey={sizeKey}
        defaultWidth={sizeKey ? 400 : undefined}
        defaultHeight={sizeKey ? 200 : undefined}
      >
        <span>content</span>
      </DockedListLayout>,
    );
  }
  const widthVar = (c: HTMLElement) =>
    (c.querySelector(".files-panel") as HTMLElement).style.getPropertyValue("--list-pane-w");
  const heightVar = (c: HTMLElement) =>
    (c.querySelector(".files-panel") as HTMLElement).style.getPropertyValue("--list-pane-h");

  it("omitted key reads the Files default and writes the Files fields", () => {
    mockPaneRect(1000);
    const { container } = renderKeyed();
    expect(widthVar(container)).toBe("372px");
    fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowLeft" });
    const st = useWorkspaceStore.getState();
    expect(st.filesLeftPaneWidthByWorktree["wt-1"]).toBe(382);
    expect(st.listSizeByContext).toEqual({});
  });

  it("sizeKey=vcs uses its own default, persists in listSizeByContext and leaves Files alone", () => {
    mockPaneRect(1000);
    const { container } = renderKeyed("vcs");
    expect(widthVar(container)).toBe("400px");
    fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowLeft" });
    const st = useWorkspaceStore.getState();
    expect(st.listSizeByContext["wt-1|vcs"]).toEqual({ w: 410 });
    expect(st.filesLeftPaneWidthByWorktree).toEqual({});
  });

  it("a stored Files width never leaks into the vcs dock", () => {
    mockPaneRect(1000);
    useWorkspaceStore.setState({ filesLeftPaneWidthByWorktree: { "wt-1": 500 } });
    const { container } = renderKeyed("vcs");
    expect(widthVar(container)).toBe("400px");
  });

  it("width and height persist independently (stacked writes h only)", () => {
    mockPaneRect(1000, 800);
    useWorkspaceStore.setState({ listSizeByContext: { "wt-1|vcs": { w: 300 } } });
    const { container } = renderKeyed("vcs", true);
    expect(heightVar(container)).toBe("200px");
    fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowDown" });
    expect(useWorkspaceStore.getState().listSizeByContext["wt-1|vcs"]).toEqual({ w: 300, h: 210 });
  });

  it("overlay carries --open and --stacked classes", () => {
    mockPaneRect(1000);
    const { container } = renderKeyed("vcs", true);
    const overlay = container.querySelector(".files-left-pane-overlay") as HTMLElement;
    expect(overlay.classList.contains("files-left-pane-overlay--open")).toBe(true);
    expect(overlay.classList.contains("files-left-pane-overlay--stacked")).toBe(true);
    expect(overlay.style.background).toBe("");
  });
});
