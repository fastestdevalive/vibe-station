import { describe, expect, it } from "vitest";
import { turnLabel } from "./StatusBar";

describe("turnLabel (5.T2)", () => {
  it("3.T1 — exported turnLabel() busy strings carry no trailing ellipsis (the WorkingIndicator's dots convey continuation)", () => {
    expect(turnLabel("thinking", 0)).toBe("Thinking");
    expect(turnLabel("responding", 0)).toBe("Responding");
    expect(turnLabel("tool", 0)).toBe("Running tool");
    expect(turnLabel("queued", 3)).toBe("Queued (3)");
    expect(turnLabel("error", 0)).toBe("Error");
    expect(turnLabel("idle", 0)).toBe("Ready");
    expect(turnLabel(undefined, 0)).toBe("Ready");
  });
});
