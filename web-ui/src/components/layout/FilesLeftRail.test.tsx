import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { FilesLeftRail } from "./FilesLeftRail";
import { registerCommand } from "@/lib/commands";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { useWorkspaceStore, DEFAULT_WORKTREE_LAYOUT, isFilesLeftPaneOpen } from "@/hooks/useStore";

const WT = "wt-1";

describe("FilesLeftRail", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      activeWorktreeId: WT,
      filesLeftPaneMode: {},
      fileTreeVisible: true,
      vcsSelectedCommitByWorktree: {},
      vcsSidebarVisibleByWorktree: {},
      layoutByWorktree: {
        [WT]: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelTab: "files" },
      },
    });
  });

  describe("Rail structure and order (§3.a, §3.b)", () => {
    it("renders Tree, Search, Outline, References, divider, Browser, Artifacts, VCS, divider, then Devices last", () => {
      render(<FilesLeftRail worktreeId={WT} />);

      // No standalone "Files" button
      expect(screen.queryByRole("button", { name: /^Files$/i })).not.toBeInTheDocument();

      const buttons = screen.getAllByRole("button");
      expect(buttons).toHaveLength(8);
      expect(buttons[0]).toHaveAccessibleName("Switch to file tree");
      expect(buttons[1]).toHaveAccessibleName("Search files");
      expect(buttons[2]).toHaveAccessibleName("Outline");
      expect(buttons[3]).toHaveAccessibleName("References");
      expect(buttons[4]).toHaveAccessibleName("Browser");
      expect(buttons[5]).toHaveAccessibleName("Artifacts");
      expect(buttons[6]).toHaveAccessibleName("Version Control");
      expect(buttons[7]).toHaveAccessibleName("Devices");

      expect(screen.getAllByRole("separator")).toHaveLength(2);
    });

    it("has a Terminal button only where desktop splits are on screen", async () => {
      const run = vi.fn();
      const off = registerCommand("toggleTerminal", { run });
      useToolsBaseStore.setState({ base: { kind: "worktree", id: WT, dir: "" } });
      const { unmount } = render(<FilesLeftRail worktreeId={WT} />);
      await userEvent.click(screen.getByRole("button", { name: "Terminal" }));
      expect(run).toHaveBeenCalledTimes(1);
      unmount();
      useToolsBaseStore.setState({ base: null });
      render(<FilesLeftRail worktreeId={WT} />);
      expect(screen.queryByRole("button", { name: "Terminal" })).not.toBeInTheDocument();
      off();
    });

    it("Devices selects the devices tool", async () => {
      const user = userEvent.setup();
      render(<FilesLeftRail worktreeId={WT} />);

      await user.click(screen.getByRole("button", { name: "Devices" }));
      expect(useWorkspaceStore.getState().layoutByWorktree[WT]?.toolPanelTab).toBe("devices");
    });

    it("with splits, a second Devices press collapses the list and leaves the pane open", async () => {
      useToolsBaseStore.setState({ base: { kind: "worktree", id: WT, dir: "" } });
      const user = userEvent.setup();
      render(<FilesLeftRail worktreeId={WT} />);
      const devices = screen.getByRole("button", { name: "Devices" });
      const visible = () => useWorkspaceStore.getState().layoutByWorktree[WT]?.toolPanelVisible;

      await user.click(devices);
      const before = visible();
      await user.click(devices);
      expect(useWorkspaceStore.getState().devicesListVisible).toBe(false);
      expect(visible()).toBe(before);
      await user.click(devices);
      expect(useWorkspaceStore.getState().devicesListVisible).toBe(true);
      useToolsBaseStore.setState({ base: null });
      useWorkspaceStore.setState({ devicesListVisible: true });
    });

    it("8.T1 — Artifacts is enabled, labelled 'Artifacts', has no badge and toggles its list mode (second press collapses)", async () => {
      const user = userEvent.setup();
      render(<FilesLeftRail worktreeId={WT} />);

      expect(screen.queryByRole("button", { name: /coming soon.*artifacts|artifacts.*coming soon/i })).not.toBeInTheDocument();
      const artifactsBtn = screen.getByRole("button", { name: "Artifacts" });
      expect(artifactsBtn).toBeEnabled();
      expect(artifactsBtn).toHaveAttribute("title", "Artifacts");
      expect(artifactsBtn).toHaveAttribute("aria-pressed", "false");
      // Decision 13: no unseen badge, the button holds the icon only.
      expect(artifactsBtn.textContent).toBe("");
      expect(artifactsBtn.querySelector(".files-left-rail__badge, [class*='badge']")).toBeNull();

      await user.click(artifactsBtn);
      expect(useWorkspaceStore.getState().filesLeftPaneMode[WT]).toBe("artifacts");
      expect(artifactsBtn).toHaveAttribute("aria-pressed", "true");
      expect(artifactsBtn).toHaveClass("files-left-rail__btn--active");
      // The tree button is no longer the pressed one.
      expect(screen.getByRole("button", { name: "Switch to file tree" })).toHaveAttribute("aria-pressed", "false");
      const s = useWorkspaceStore.getState();
      expect(isFilesLeftPaneOpen(s.fileTreeVisible, s.filesLeftPaneMode[WT]!)).toBe(true);

      // Press the active icon again: collapses the list (R9).
      await user.click(artifactsBtn);
      const after = useWorkspaceStore.getState();
      expect(isFilesLeftPaneOpen(after.fileTreeVisible, after.filesLeftPaneMode[WT]!)).toBe(false);
    });

    it("8.T1 — other rail buttons are unchanged by the Artifacts mode (tree still switches back)", async () => {
      const user = userEvent.setup();
      render(<FilesLeftRail worktreeId={WT} />);
      await user.click(screen.getByRole("button", { name: "Artifacts" }));
      await user.click(screen.getByRole("button", { name: "Outline" }));
      expect(useWorkspaceStore.getState().filesLeftPaneMode[WT]).toBe("outline");
      expect(screen.getByRole("button", { name: "Artifacts" })).toHaveAttribute("aria-pressed", "false");
    });

    it("clicking VCS switches the active tool to vcs", async () => {
      const user = userEvent.setup();
      render(<FilesLeftRail worktreeId={WT} />);

      const vcsBtn = screen.getByRole("button", { name: "Version Control" });
      await user.click(vcsBtn);

      expect(useWorkspaceStore.getState().layoutByWorktree[WT]?.toolPanelTab).toBe("vcs");
      expect(vcsBtn).toHaveAttribute("aria-pressed", "true");
    });

    it("VCS icon toggles the commit dock with a commit open", async () => {
      const user = userEvent.setup();
      useWorkspaceStore.setState({
        layoutByWorktree: {
          [WT]: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelTab: "vcs" },
        },
        vcsSelectedCommitByWorktree: { [WT]: { sha: "abc1234def" } },
        vcsSidebarVisibleByWorktree: { [WT]: true },
      });
      render(<FilesLeftRail worktreeId={WT} />);

      const vcsBtn = screen.getByRole("button", { name: "Version Control" });
      // Sidebar visible (State B) → pressed
      expect(vcsBtn).toHaveAttribute("aria-pressed", "true");

      // Tap again → closes the changed-file sidebar (State C), still on VCS.
      await user.click(vcsBtn);
      expect(useWorkspaceStore.getState().vcsSidebarVisibleByWorktree[WT]).toBe(false);
      expect(useWorkspaceStore.getState().layoutByWorktree[WT]?.toolPanelTab).toBe("vcs");

      // Tap again → re-opens the sidebar (back to State B).
      await user.click(vcsBtn);
      expect(useWorkspaceStore.getState().vcsSidebarVisibleByWorktree[WT]).toBe(true);
    });

    it("VCS icon toggles the commit dock with no commit open, like the Files icons", async () => {
      const user = userEvent.setup();
      useWorkspaceStore.setState({
        layoutByWorktree: {
          [WT]: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelTab: "vcs" },
        },
        vcsSelectedCommitByWorktree: { [WT]: null },
      });
      render(<FilesLeftRail worktreeId={WT} />);

      const vcsBtn = screen.getByRole("button", { name: "Version Control" });
      expect(vcsBtn).toHaveAttribute("aria-pressed", "true");

      // Tapping again closes the dock (and raises the shared transition hint); the tab stays VCS and the icon stays active.
      await user.click(vcsBtn);
      expect(useWorkspaceStore.getState().layoutByWorktree[WT]?.toolPanelTab).toBe("vcs");
      expect(useWorkspaceStore.getState().vcsSidebarVisibleByWorktree[WT]).toBe(false);
      expect(useWorkspaceStore.getState().layoutTransitionHint).toBe("files");
      expect(vcsBtn).toHaveAttribute("aria-pressed", "true");
      await user.click(vcsBtn);
      expect(useWorkspaceStore.getState().vcsSidebarVisibleByWorktree[WT]).toBe(true);
    });
  });

  describe("Files modes and click behavior (§3.c)", () => {
    it("clicking search icon calls setFilesLeftPaneMode(wt, 'search')", async () => {
      const user = userEvent.setup();
      render(<FilesLeftRail worktreeId={WT} />);

      await user.click(screen.getByRole("button", { name: "Search files" }));

      expect(useWorkspaceStore.getState().filesLeftPaneMode[WT]).toBe("search");
    });

    it("clicking tree icon calls setFilesLeftPaneMode(wt, 'tree')", async () => {
      const user = userEvent.setup();
      useWorkspaceStore.setState({ filesLeftPaneMode: { [WT]: "search" } });
      render(<FilesLeftRail worktreeId={WT} />);

      await user.click(screen.getByRole("button", { name: "Switch to file tree" }));

      expect(useWorkspaceStore.getState().filesLeftPaneMode[WT]).toBe("tree");
    });

    it("active mode icon has aria-pressed=true; inactive mode is false", () => {
      useWorkspaceStore.setState({ filesLeftPaneMode: { [WT]: "search" } });
      render(<FilesLeftRail worktreeId={WT} />);

      expect(screen.getByRole("button", { name: "Search files" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "Switch to file tree" })).toHaveAttribute("aria-pressed", "false");
    });

    it("defaults to tree mode when the worktree has no entry", () => {
      render(<FilesLeftRail worktreeId={WT} />);

      expect(screen.getByRole("button", { name: "Switch to file tree" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "Search files" })).toHaveAttribute("aria-pressed", "false");
    });

    it("press-active-icon-again-to-close closes the expanded panel", async () => {
      const user = userEvent.setup();
      useWorkspaceStore.setState({ fileTreeVisible: true, filesLeftPaneMode: { [WT]: "tree" } });
      render(<FilesLeftRail worktreeId={WT} />);

      const treeBtn = screen.getByRole("button", { name: "Switch to file tree" });
      expect(treeBtn).toHaveAttribute("aria-pressed", "true");

      await user.click(treeBtn);
      expect(useWorkspaceStore.getState().fileTreeVisible).toBe(false);
    });

    it("mode icons remain visible when panel is closed, and the current mode stays highlighted (Files tool is still active)", () => {
      useWorkspaceStore.setState({ fileTreeVisible: false, filesLeftPaneMode: { [WT]: "tree" } });
      render(<FilesLeftRail worktreeId={WT} />);

      const treeBtn = screen.getByRole("button", { name: "Switch to file tree" });
      const searchBtn = screen.getByRole("button", { name: "Search files" });

      expect(treeBtn).toBeInTheDocument();
      expect(searchBtn).toBeInTheDocument();
      // The Files tool is active (tab = files), so its current mode stays
      // highlighted even with the panel collapsed — clicking it re-opens in
      // that mode. Inactive modes stay unpressed.
      expect(treeBtn).toHaveAttribute("aria-pressed", "true");
      expect(searchBtn).toHaveAttribute("aria-pressed", "false");
    });

    it("clicking a mode icon while the panel is closed opens it", async () => {
      const user = userEvent.setup();
      useWorkspaceStore.setState({ fileTreeVisible: false });
      render(<FilesLeftRail worktreeId={WT} />);

      await user.click(screen.getByRole("button", { name: "Search files" }));

      expect(useWorkspaceStore.getState().fileTreeVisible).toBe(true);
      expect(useWorkspaceStore.getState().filesLeftPaneMode[WT]).toBe("search");
    });

    it("clicking Tree/Search/Outline/References when VCS is active switches back to files and opens that mode", async () => {
      const user = userEvent.setup();
      useWorkspaceStore.setState({
        fileTreeVisible: false,
        layoutByWorktree: {
          [WT]: { ...DEFAULT_WORKTREE_LAYOUT, toolPanelTab: "vcs" },
        },
      });
      render(<FilesLeftRail worktreeId={WT} />);

      await user.click(screen.getByRole("button", { name: "Search files" }));

      expect(useWorkspaceStore.getState().layoutByWorktree[WT]?.toolPanelTab).toBe("files");
      expect(useWorkspaceStore.getState().fileTreeVisible).toBe(true);
      expect(useWorkspaceStore.getState().filesLeftPaneMode[WT]).toBe("search");
    });

    it("clicking outline icon calls setFilesLeftPaneMode(wt, 'outline')", async () => {
      const user = userEvent.setup();
      render(<FilesLeftRail worktreeId={WT} />);

      await user.click(screen.getByRole("button", { name: "Outline" }));

      expect(useWorkspaceStore.getState().filesLeftPaneMode[WT]).toBe("outline");
      expect(screen.getByRole("button", { name: "Outline" })).toHaveAttribute("aria-pressed", "true");
    });

    it("clicking references icon calls setFilesLeftPaneMode(wt, 'references')", async () => {
      const user = userEvent.setup();
      render(<FilesLeftRail worktreeId={WT} />);

      await user.click(screen.getByRole("button", { name: "References" }));

      expect(useWorkspaceStore.getState().filesLeftPaneMode[WT]).toBe("references");
      expect(screen.getByRole("button", { name: "References" })).toHaveAttribute("aria-pressed", "true");
    });
  });
  describe("References revealed with the file tree hidden", () => {
    const paneOpen = () => {
      const s = useWorkspaceStore.getState();
      return isFilesLeftPaneOpen(s.fileTreeVisible, s.filesLeftPaneMode[WT] ?? "tree");
    };

    it("pressing the active References icon closes the pane (no stuck-open state)", async () => {
      const user = userEvent.setup();
      useWorkspaceStore.getState().revealReferences(WT, {
        worktreeId: WT,
        path: "a.ts",
        line: 0,
        character: 0,
        symbol: "x",
      });
      useWorkspaceStore.setState({ fileTreeVisible: false });
      expect(paneOpen()).toBe(true);
      render(<FilesLeftRail worktreeId={WT} />);
      await user.click(screen.getByRole("button", { name: "References" }));
      expect(paneOpen()).toBe(false);
      // …and it re-opens on the next press.
      await user.click(screen.getByRole("button", { name: "References" }));
      expect(paneOpen()).toBe(true);
    });

    it("revealTextSearch from a references-only pane keeps the pane open in search mode", () => {
      useWorkspaceStore.setState({ fileTreeVisible: false, filesLeftPaneMode: { [WT]: "references" } });
      useWorkspaceStore.getState().revealTextSearch(WT, "needle");
      const s = useWorkspaceStore.getState();
      expect(s.filesLeftPaneMode[WT]).toBe("search");
      expect(paneOpen()).toBe(true);
    });
  });
});
