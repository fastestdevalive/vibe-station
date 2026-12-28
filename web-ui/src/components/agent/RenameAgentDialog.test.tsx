import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { RenameAgentDialog } from "./RenameAgentDialog";

describe("RenameAgentDialog", () => {
  it("leaves an unchanged long automatic name alone, and saves an edited one", async () => {
    const api = createMockApi();
    const rename = vi.spyOn(api, "renameSession");
    const long = "a".repeat(64);
    useServerStore.setState({ sessions: [{ id: "s1", type: "agent", name: long } as Session] });
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<RenameAgentDialog api={api} sessionId="s1" onClose={onClose} />);

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(rename).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();

    await user.clear(screen.getByLabelText("Agent name"));
    await user.type(screen.getByLabelText("Agent name"), "short{Enter}");
    await waitFor(() => expect(rename).toHaveBeenCalledWith("s1", "short"));
  });
});
