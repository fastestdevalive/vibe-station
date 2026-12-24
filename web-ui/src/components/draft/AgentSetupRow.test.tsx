import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { SupportedCli } from "@/api/types";
import { AgentSetupRow } from "./AgentSetupRow";
import type { AgentSetupState } from "./useAgentSetup";

function renderRow(listCliModels: ReturnType<typeof vi.fn>, setup: Partial<AgentSetupState> = {}) {
  render(
    <AgentSetupRow
      api={{ listCliModels } as unknown as ApiInstance}
      setup={{ cli: "cursor", model: "", shownModel: "", modeId: "", pickModel: vi.fn(), ...setup } as unknown as AgentSetupState}
      modes={[]}
      clis={[{ id: "cursor" } as unknown as SupportedCli]}
      channel="json"
      onCliChange={vi.fn()}
      onNewMode={vi.fn()}
    />,
  );
}

describe("AgentSetupRow", () => {
  it("a failed model list offers Retry instead of a text field, says what will start, and recovers", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ models: [], error: "CLI not signed in" })
      .mockResolvedValueOnce({ models: ["gpt-5"] });
    renderRow(list);

    const retry = await screen.findByRole("button", { name: "Can't load models. Retry" });
    expect(retry).toHaveAttribute("title", "CLI not signed in");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("default model");

    // Printed, not only a tooltip.
    expect(screen.getByRole("status")).toHaveTextContent("CLI not signed in");

    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Model" })).toHaveFocus());
    expect(await screen.findByRole("option", { name: "gpt-5" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("a picked model survives a failed list and can be dropped for the default", async () => {
    const pickModel = vi.fn();
    renderRow(vi.fn().mockRejectedValue(new Error("offline")), { model: "gpt-5", shownModel: "gpt-5", pickModel });
    expect(await screen.findByRole("status")).toHaveTextContent("Will start with gpt-5.");
    fireEvent.click(screen.getByRole("button", { name: "Use default" }));
    expect(pickModel).toHaveBeenCalledWith("");
  });
});
