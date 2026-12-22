import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockMcpStatus } from "@/api/mockMcp";
import { McpConnect } from "./McpConnect";
import { __resetMcpBootForTests, setMcpStatus } from "./useMcp";

const expiresAt = () => Math.floor(Date.now() / 1000) + 600;

function mount() {
  const api = {
    createMcpConnectCode: vi.fn().mockImplementation(async () => ({ code: "KX4M-92PQ", expiresAt: expiresAt() })),
    cancelMcpConnectCode: vi.fn().mockResolvedValue(mockMcpStatus("on")),
  };
  setMcpStatus(mockMcpStatus("on"));
  render(<McpConnect api={api} />);
  return api;
}

describe("McpConnect", () => {
  afterEach(() => {
    vi.useRealTimers();
    __resetMcpBootForTests();
  });

  it("warns for Full control and hides the code once an app has used it", async () => {
    const user = userEvent.setup();
    const api = mount();
    await user.click(screen.getByRole("button", { name: "Connect an app" }));
    expect(screen.getByRole("radio", { name: /^Control, agents ask/ })).toHaveAttribute("aria-checked", "true");
    await user.click(screen.getByRole("radio", { name: /^Full control/ }));
    expect(screen.getByText("Code can run on this computer without asking you.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create code" }));
    expect(api.createMcpConnectCode).toHaveBeenCalledWith("full");
    expect(screen.getByText("KX4M-92PQ")).toBeInTheDocument();
    act(() => setMcpStatus(mockMcpStatus("connected")));
    expect(screen.queryByText("KX4M-92PQ")).toBeNull();
  });

  it("drops the code when it expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.click(screen.getByRole("button", { name: "Connect an app" }));
    await user.click(screen.getByRole("button", { name: "Create code" }));
    act(() => vi.advanceTimersByTime(601_000));
    expect(screen.queryByText("KX4M-92PQ")).toBeNull();
  });
});
