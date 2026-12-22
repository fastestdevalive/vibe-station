import { describe, expect, it } from "vitest";
import { mockMcpStatus } from "@/api/mockMcp";
import { chipKind } from "./mcpLabels";

describe("chipKind", () => {
  it("is hidden when off or unknown", () => {
    expect(chipKind(null, Date.now())).toBeNull();
    expect(chipKind(mockMcpStatus("off"), Date.now())).toBeNull();
  });

  it("takes the first match: approval, down, moved, starting/setup, in use, on", () => {
    const now = Date.now();
    const pending = mockMcpStatus("approval").pending;
    const inUse = mockMcpStatus("use").apps;
    const down = mockMcpStatus("down");
    expect(chipKind({ ...down, pending, addressChanged: true }, now)).toBe("ask");
    expect(chipKind({ ...down, addressChanged: true }, now)).toBe("down");
    expect(chipKind(mockMcpStatus("port"), now)).toBe("down");
    expect(chipKind({ ...mockMcpStatus("moved"), apps: inUse }, now)).toBe("moved");
    expect(chipKind({ ...mockMcpStatus("starting"), apps: inUse }, now)).toBe("start");
    expect(chipKind(mockMcpStatus("sign"), now)).toBe("setup");
    expect(chipKind(mockMcpStatus("use"), now)).toBe("use");
    expect(chipKind(mockMcpStatus("use"), now + 11_000)).toBe("on");
    expect(chipKind(mockMcpStatus("connected"), now)).toBe("on");
  });
});
