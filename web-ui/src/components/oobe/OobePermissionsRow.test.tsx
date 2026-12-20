import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createMockApi, type MockApi } from "@/api/mock";
import type { SupportedCli } from "@/api/types";
import { OobePermissionsRow } from "./OobePermissionsRow";

function cli(over: Partial<SupportedCli>): SupportedCli {
  return {
    id: "a",
    defaultModel: "m",
    supportsJson: true,
    supportsTerminalDelivery: false,
    supportsTerminalComments: false,
    importsNativeHistory: false,
    supportsJsonToTerminalResume: false,
    detected: true,
    starterBundleNames: [],
    usingFallbackOnly: false,
    defaultChannel: "json",
    defaultChannelOverridden: false,
    ...over,
  };
}

const CLIS = [
  cli({ id: "a", detected: true, askCaveatJson: "Caveat for detected.", askUnsupportedTmux: "Unsupported for detected." }),
  cli({ id: "b", detected: false, askCaveatJson: "Caveat for missing.", askUnsupportedJson: "Unsupported for missing." }),
];

function setup() {
  const api = createMockApi() as MockApi;
  vi.spyOn(api, "getSettings").mockResolvedValue({} as never);
  return api;
}

describe("OobePermissionsRow", () => {
  it("shows the Auto-approve default text", async () => {
    render(<OobePermissionsRow api={setup()} clis={[]} />);
    expect(await screen.findByText(/Agents run on Auto-approve by default/)).toBeInTheDocument();
  });

  it("clicking Ask saves it, and shows caveats only for detected CLIs", async () => {
    const api = setup();
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    render(<OobePermissionsRow api={api} clis={CLIS} />);
    await waitFor(() => expect(screen.getByRole("radio", { name: "Ask" })).toBeEnabled());
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Ask" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ permissions: { default: "ask" } }));
    expect(await screen.findByText("Caveat for detected.")).toBeInTheDocument();
    expect(screen.getByText("Unsupported for detected.")).toBeInTheDocument();
    // A can't-ask reason is styled as such, never as a plain caveat.
    expect(screen.getByText("Unsupported for detected.").closest(".perm-caveat")).toHaveClass("perm-caveat--cant");
    expect(screen.getByText("Caveat for detected.").closest(".perm-caveat")).not.toHaveClass("perm-caveat--cant");
    expect(screen.queryByText("Caveat for missing.")).toBeNull();
    expect(screen.queryByText("Unsupported for missing.")).toBeNull();
  });

  it("reverts and shows the error when the save fails", async () => {
    const api = setup();
    vi.spyOn(api, "updateSettings").mockRejectedValue(new Error("save failed"));
    render(<OobePermissionsRow api={api} clis={[]} />);
    await waitFor(() => expect(screen.getByRole("radio", { name: "Ask" })).toBeEnabled());
    fireEvent.click(screen.getByRole("radio", { name: "Ask" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("save failed");
    expect(screen.getByRole("radio", { name: "Auto-approve" })).toHaveAttribute("aria-checked", "true");
  });
});
