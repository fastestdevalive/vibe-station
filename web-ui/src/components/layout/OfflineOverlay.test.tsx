import { render, act } from "@testing-library/react";
import { describe, it, expect } from "vitest";
import { OfflineOverlay } from "./OfflineOverlay";
import type { ApiInstance, ConnectionState } from "@/api";

describe("OfflineOverlay keyboard block", () => {
  it("keeps focus out of the covered pane while down, without remounting it, and gives it back", async () => {
    let emit: (s: ConnectionState) => void = () => {};
    const api = {
      getConnectionState: () => "online",
      subscribeConnection: (h: (s: ConnectionState) => void) => {
        emit = h;
        return () => {};
      },
    } as unknown as ApiInstance;
    const { getByRole } = render(
      <div>
        <OfflineOverlay api={api} />
        <textarea />
      </div>,
    );
    const input = getByRole("textbox");
    input.focus();

    act(() => emit("offline"));
    expect(document.activeElement).toBe(document.body);
    input.focus();
    expect(document.activeElement).toBe(document.body);

    await act(async () => emit("online"));
    expect(getByRole("textbox")).toBe(input);
    expect(document.activeElement).toBe(input);
  });
});
