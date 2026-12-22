import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockMcpStatus } from "@/api/mockMcp";
import type { McpPendingRequest } from "@/api/types";
import { ALLOW_ARM_MS, McpApprovalPrompt } from "./McpApprovalPrompt";
import { withoutExpired } from "./mcpLabels";

const request = (p: Partial<McpPendingRequest> = {}): McpPendingRequest => ({
  ...mockMcpStatus("approval").pending[0]!,
  ...p,
});

function mount(req: McpPendingRequest) {
  const api = {
    approveMcpRequest: vi.fn().mockResolvedValue(mockMcpStatus("connected")),
    denyMcpRequest: vi.fn().mockResolvedValue(mockMcpStatus("on")),
  };
  const { rerender } = render(<McpApprovalPrompt key={req.id} api={api} request={req} count={1} />);
  const show = (next: McpPendingRequest) =>
    rerender(<McpApprovalPrompt key={next.id} api={api} request={next} count={1} />);
  return Object.assign(api, { show });
}

/** Past the delay before Allow works. */
const arm = () => act(() => vi.advanceTimersByTime(ALLOW_ARM_MS));

describe("McpApprovalPrompt", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not let a double-click on Allow approve the next app in the queue", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api = mount(request());
    arm();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    api.show(request({ id: "req-2", clientName: "Gemini" }));
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect(api.approveMcpRequest).toHaveBeenCalledTimes(1);
  });

  it("drops a request that has run out", () => {
    const status = mockMcpStatus("approval");
    const expiresAt = status.pending[0]!.expiresAt * 1000;
    expect(withoutExpired(status, expiresAt - 1_000).pending).toHaveLength(1);
    expect(withoutExpired(status, expiresAt + 6_000).pending).toHaveLength(0);
  });

  it("opens with nothing focused and Enter never approves", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api = mount(request());
    arm();
    expect(document.activeElement).toBe(document.body);
    await user.keyboard("{Enter}");
    screen.getByRole("button", { name: "Allow" }).focus();
    await user.keyboard("{Enter}");
    expect(api.approveMcpRequest).not.toHaveBeenCalled();
  });

  it("preselects what the daemon says and warns for Full control", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api = mount(request({ preselect: "read", hostKind: "unknown", redirectHost: "helper.example.dev" }));
    expect(screen.getByRole("radio", { name: /^Read only/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/without asking you\./)).toBeNull();
    await user.click(screen.getByRole("radio", { name: /^Full control/ }));
    // Outside the scrolling body, so it can't be scrolled away while Allow is in reach.
    const warning = screen.getByText("Code can run on this computer without asking you.");
    expect(warning.closest(".mcp-ask__body")).toBeNull();
    arm();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect(api.approveMcpRequest).toHaveBeenCalledWith("req-1", "full");
  });
});
