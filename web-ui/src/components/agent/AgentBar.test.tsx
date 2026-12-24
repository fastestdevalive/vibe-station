import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatOptionsButton } from "@/components/chat-options/ChatOptionsMenu";
import { createMockApi } from "@/api/mock";
import { api } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import type { Session } from "@/api/types";

const session = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  name: id,
  worktreeId: "wt-1",
  projectId: "proj-1",
  modeId: "m1",
  type: "agent",
  isMain: false,
  state: "idle",
  lifecycleState: "idle",
  tmuxName: id,
  channel: "tmux",
  createdAt: "",
  ...over,
});

describe("agent actions in the ⋮ menu", () => {
  beforeEach(() => {
    createMockApi();
    useWorkspaceStore.setState({ sessionStates: {} });
    useServerStore.getState().replaceAll({
      projects: [],
      worktrees: [],
      sessions: [session("lead"), session("kid", { parentSessionId: "lead" })],
    });
  });

  it("confirms before terminating, naming what happens to subagents", async () => {
    const user = userEvent.setup();
    const terminate = vi.spyOn(api, "terminateSession").mockResolvedValue({ ok: true });
    render(<ChatOptionsButton sessionId="lead" variant="terminal" />);
    await user.click(screen.getByRole("button", { name: "Chat options" }));
    await user.click(screen.getByRole("menuitem", { name: "Terminate agent…" }));
    const dialog = screen.getByRole("dialog", { name: "Terminate lead?" });
    expect(within(dialog).getByText(/Its 1 subagent keeps running and stops reporting to it\./)).toBeInTheDocument();
    expect(terminate).not.toHaveBeenCalled();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
    await user.click(within(dialog).getByRole("button", { name: "Terminate agent" }));
    expect(terminate).toHaveBeenCalledWith("lead");
  });

  it("offers Stop reporting to a subagent, and never lets an agent report into its own subtree", async () => {
    const user = userEvent.setup();
    const delink = vi.spyOn(api, "delinkSession").mockResolvedValue({ ok: true });
    const { unmount } = render(<ChatOptionsButton sessionId="lead" variant="terminal" />);
    await user.click(screen.getByRole("button", { name: "Chat options" }));
    expect(screen.queryByRole("menuitem", { name: /Report to/ })).not.toBeInTheDocument();
    unmount();
    render(<ChatOptionsButton sessionId="kid" variant="terminal" />);
    await user.click(screen.getByRole("button", { name: "Chat options" }));
    await user.click(screen.getByRole("menuitem", { name: "Stop reporting" }));
    expect(delink).toHaveBeenCalledWith("kid");
  });
});
