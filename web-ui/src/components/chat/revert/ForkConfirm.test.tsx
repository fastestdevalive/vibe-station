import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { FORK_SETTLE_MS, ForkConfirm } from "./ForkConfirm";
import { useForkFlow, type ForkFlow } from "./useForkFlow";

afterEach(() => vi.restoreAllMocks());

function setup() {
  const api = createMockApi();
  const fork = vi.spyOn(api, "forkSession").mockReturnValue(new Promise(() => {}));
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  /** Past the window in which a just-opened dialog takes no answer. */
  const settle = () => (now += FORK_SETTLE_MS);
  const flow: { current?: ForkFlow; go?: (to: string) => void } = {};
  function Chat() {
    flow.current = useForkFlow(api, "s1");
    flow.go = useNavigate();
    return <ForkConfirm flow={flow.current} busy={false} archived={false} />;
  }
  render(
    <MemoryRouter>
      <Chat />
    </MemoryRouter>,
  );
  const ask = (include: "before" | "through") => act(() => flow.current!.ask("t1", include));
  const go = (to: string) => act(() => flow.go!(to));
  return { fork, ask, settle, go };
}

const button = (name: string) => screen.getByRole("button", { name });
const dialog = () => screen.queryByRole("dialog");

describe("Fork confirmation", () => {
  it("forks nothing on Cancel, Esc or leaving the chat", async () => {
    const user = userEvent.setup();
    const { fork, ask, settle, go } = setup();
    ask("before");
    expect(screen.getByText(/up to before this message, and the message in its composer/)).toBeTruthy();
    settle();
    await user.click(button("Cancel"));
    expect(dialog()).toBeNull();
    ask("through");
    expect(screen.getByText(/up to this reply/)).toBeTruthy();
    settle();
    await user.keyboard("{Escape}");
    expect(dialog()).toBeNull();
    ask("through");
    go("/elsewhere");
    expect(dialog()).toBeNull();
    expect(fork).not.toHaveBeenCalled();
  });

  it("takes no answer from the second click of a double click on the row icon", async () => {
    const user = userEvent.setup();
    const { fork, ask } = setup();
    ask("before");
    await user.click(button("Fork"));
    await user.click(document.querySelector(".dialog-overlay")!);
    expect(dialog()).toBeTruthy();
    expect(fork).not.toHaveBeenCalled();
  });

  it("forks once on a double click, and does not ask again while it runs", async () => {
    const user = userEvent.setup();
    const { fork, ask, settle } = setup();
    ask("through");
    settle();
    await user.dblClick(button("Fork"));
    ask("through");
    expect(dialog()).toBeNull();
    expect(fork).toHaveBeenCalledTimes(1);
    expect(fork).toHaveBeenCalledWith("s1", { turnId: "t1", include: "through" });
  });
});
