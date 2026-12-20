import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { createMockApi, type MockApi } from "@/api/mock";
import { OobeStep3Doctor } from "./OobeStep3Doctor";

describe("OobeStep3Doctor permissions line", () => {
  it("shows the default from settings", async () => {
    const api = createMockApi() as MockApi;
    vi.spyOn(api, "getSettings").mockResolvedValue({ permissions: { default: "ask" } } as never);
    render(<OobeStep3Doctor api={api} onCompleted={vi.fn()} />);
    expect(await screen.findByText("Permissions: Ask by default")).toBeInTheDocument();
    expect(screen.getByText(/change this later in Settings/)).toBeInTheDocument();
  });

  it("hides it when settings fail to load", async () => {
    const api = createMockApi() as MockApi;
    const spy = vi.spyOn(api, "getSettings").mockRejectedValue(new Error("nope"));
    render(<OobeStep3Doctor api={api} onCompleted={vi.fn()} />);
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(screen.queryByTestId("oobe-step3-permissions")).toBeNull();
  });
});
