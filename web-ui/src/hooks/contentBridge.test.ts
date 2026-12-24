import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installContentBridge, pinNextOpen } from "@/hooks/contentBridge";
import { useServerStore } from "@/hooks/useServerStore";
import { baseKey, fileTab } from "@/lib/baseLayout";
import { _resetBaseLayouts, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { registerContentOpener } from "@/lib/openContent";
import { setToolsBase, toolsHasContent } from "@/lib/toolsPaneView";

const WT = "wt-1";
const openContent = vi.fn();
let uninstall: () => void;
let unregister: () => void;

beforeEach(() => {
  openContent.mockReset();
  useWorkspaceStore.setState({
    activeWorktreeId: WT,
    activeDirectContextId: null,
    activeFilePath: null,
    peekFile: null,
    diffScopeByWorktree: {},
    openFileTabsByWorktree: {},
    activeFileTabIdxByWorktree: {},
    lastFileByWorktree: {},
  });
  setToolsBase({ kind: "worktree", id: WT, dir: "" });
  unregister = registerContentOpener({ openContent, focusedContentTab: () => null });
  uninstall = installContentBridge();
});

afterEach(() => {
  uninstall();
  unregister();
  setToolsBase(null);
});

const opened = () => openContent.mock.calls.map(([tab, opts]) => [tab.kind, tab.path, opts.pin]);

describe("content bridge", () => {
  it("opens a preview tab for a file open, again on a re-click, and a pinned one on request", () => {
    const { setActiveFile, openFileTabNew } = useWorkspaceStore.getState();
    setActiveFile("a.ts");
    useWorkspaceStore.getState().setActiveFile("a.ts");
    pinNextOpen();
    openFileTabNew(WT, "b.ts");
    expect(opened()).toEqual([
      ["file", "a.ts", false],
      ["file", "a.ts", false],
      ["file", "b.ts", true],
    ]);
  });

  it("lets a preview overwrite only a preview file's entry in the open-files list", () => {
    const base = { kind: "worktree", id: WT, dir: "" } as const;
    const tabs = [fileTab({ kind: "worktree", id: WT }, "kept.ts"), fileTab({ kind: "worktree", id: WT }, "seen.ts", { preview: true })];
    useBaseLayoutStore.setState({
      entries: {
        [baseKey(base)]: {
          ref: base,
          server: { rev: 1, json: { version: 1, root: null, groups: {}, tabs: Object.fromEntries(tabs.map((t) => [t.id, t])) } },
          pending: [],
          inFlight: false,
          status: "ready",
          readOnly: false,
        },
      },
    });
    useServerStore.setState({ loaded: true, sessions: [] });
    useWorkspaceStore.setState({ openFileTabsByWorktree: { [WT]: ["kept.ts", "seen.ts"] }, activeFileTabIdxByWorktree: { [WT]: 0 } });
    useWorkspaceStore.getState().setActiveFile("next.ts");
    expect(useWorkspaceStore.getState().openFileTabsByWorktree[WT]).toEqual(["kept.ts", "next.ts"]);
    _resetBaseLayouts();
  });

  it("opens nothing when a file is closed", () => {
    const st = useWorkspaceStore.getState();
    st.openFileTabNew(WT, "a.ts");
    st.openFileTabNew(WT, "b.ts");
    openContent.mockReset();
    useWorkspaceStore.getState().closeFileTab(WT, 1);
    expect(openContent).not.toHaveBeenCalled();
  });

  it("opens a diff tab while the Changes view is on", () => {
    useWorkspaceStore.setState({ diffScopeByWorktree: { [WT]: "local" } });
    useWorkspaceStore.getState().setActiveFile("a.ts");
    expect(opened()).toEqual([["diff", "a.ts", false]]);
  });

  it("leaves the pane's own preview alone without a base on screen", () => {
    setToolsBase(null);
    useWorkspaceStore.getState().setActiveFile("a.ts");
    expect(openContent).not.toHaveBeenCalled();
    expect(toolsHasContent(useWorkspaceStore.getState(), WT, "files")).toBe(true);
  });

  it("gives the tools pane no content column while splits show the files", () => {
    useWorkspaceStore.getState().setActiveFile("a.ts");
    expect(toolsHasContent(useWorkspaceStore.getState(), WT, "files")).toBe(false);
  });
});
