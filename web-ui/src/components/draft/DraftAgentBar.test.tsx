import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { api } from "@/api";
import type { Project, Session, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { DraftAgentBar, LocalDraftAgentBar } from "./DraftAgentBar";

const draft = (over: Partial<Session>) =>
  ({ id: "d1", projectId: "p1", worktreeId: null, type: "agent", state: "drafting", ...over }) as Session;

describe("DraftAgentBar", () => {
  it("says where the draft lives and follows what is typed as its name", () => {
    useServerStore.setState({ projects: [{ id: "p1", name: "low-water" } as Project], sessions: [] });
    const { rerender } = render(<DraftAgentBar api={api} session={draft({})} />, { wrapper: MemoryRouter });
    expect(screen.getByText("low-water")).toBeInTheDocument();
    expect(screen.getByText("New agent…")).toBeInTheDocument();
    rerender(<DraftAgentBar api={api} session={draft({ draftPrompt: "fix the broken level three scene now" })} />);
    expect(screen.getByText("fix the broken level three")).toBeInTheDocument();
  });

  it("names the existing worktree a full-screen draft has selected", () => {
    useServerStore.setState({
      projects: [{ id: "p1", name: "low-water" } as Project],
      worktrees: [{ id: "w1", projectId: "p1", branch: "feat/tides" } as Worktree],
      sessions: [],
    });
    const config = { entryPoint: "direct", useWorktree: true, worktreeChoice: "existing", existingWorktreeId: "w1" };
    render(<DraftAgentBar api={api} session={draft({ draftConfig: config as Session["draftConfig"] })} />, {
      wrapper: MemoryRouter,
    });
    expect(screen.getByText("feat/tides")).toBeInTheDocument();
  });

  it("shows a new subagent's parent and place before it has a session", () => {
    useServerStore.setState({ projects: [{ id: "p1", name: "low-water" } as Project], sessions: [] });
    render(
      <LocalDraftAgentBar parent={draft({ id: "a1", name: "main", state: "idle" })} vibeId={null} cli="claude" isJson prompt="" />,
      { wrapper: MemoryRouter },
    );
    expect(screen.getByText("low-water")).toBeInTheDocument();
    expect(screen.getByText("main")).toBeInTheDocument();
    expect(screen.getByText("New agent…")).toBeInTheDocument();
  });

  it("goes to the parent when it is tapped on the new-subagent page", () => {
    useServerStore.setState({ projects: [{ id: "p1", name: "low-water" } as Project], sessions: [] });
    function Path() {
      return <output>{useLocation().pathname}</output>;
    }
    render(
      <MemoryRouter initialEntries={["/draft/subagent/a1"]}>
        <LocalDraftAgentBar parent={draft({ id: "a1", name: "main", state: "idle" })} vibeId={null} cli="claude" isJson prompt="" />
        <Path />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /main/ }));
    expect(screen.getByRole("status")).toHaveTextContent("/project/p1/a1");
  });
});
