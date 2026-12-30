import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { DemoEnvProvider } from "@/context/DemoEnv";
import { useWorkspaceStore } from "@/hooks/useStore";
import { Layout } from "./Layout";
import { ActionsHost } from "./TopActionsSlot";
import { WorkspaceActions } from "./WorkspaceActions";

vi.mock("@/components/layout/PaneFullscreenChrome", () => ({
  PaneFullscreenChrome: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-resizable-panels", () => ({
  PanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Panel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PanelResizeHandle: () => <div />,
}));

const TOGGLE = "Toggle tool panel";

function setTools(visible: boolean) {
  act(() => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-own",
      workspacePaneFullscreen: null,
      layoutTransitionHint: null,
      layoutByWorktree: {
        "wt-own": {
          toolPanelVisible: visible,
          toolPanelTab: "files",
          terminalDockVisible: false,
          toolSplitOrientation: "horizontal",
          layoutMode: "classic",
          activeWorkspaceId: null,
          scratchCanvas: null,
          canvasToolbarVisible: true,
        },
      },
    });
  });
}

function ui() {
  return (
    <DemoEnvProvider value={{ demo: false } as never}>
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={
          <div data-testid="agent-host">
            <ActionsHost zone="agent" />
          </div>
        }
        toolPanel={
          <div data-testid="tools-host">
            <ActionsHost zone="tools" />
          </div>
        }
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        isClassicLayout
        actionsGroup={<WorkspaceActions isMobile={false} onOpenQuickOpen={() => {}} canvasWorktreeId="wt-own" />}
      />
    </DemoEnvProvider>
  );
}

describe("WorkspaceActions", () => {
  beforeEach(() => setTools(true));

  it("desktop: the toggle is the chip's only button; there is no '...' menu", () => {
    render(ui());
    const chip = document.querySelector(".top-actions-anchor") as HTMLElement;
    expect(
      within(chip).getAllByRole("button"),
      "chip width is --top-actions-w (1 button): bump it in workspace.css and CHIP_W (anchorCss.test.ts)",
    ).toEqual([screen.getByLabelText(TOGGLE)]);
    expect(screen.queryByLabelText("More options")).not.toBeInTheDocument();
  });

  it("phone: the '...' menu's Search anything opens Quick Open and closes the menu", () => {
    const open = vi.fn();
    render(<WorkspaceActions isMobile onOpenQuickOpen={open} canvasWorktreeId={null} />);
    fireEvent.click(screen.getByLabelText("More options"));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Search anything/ }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
