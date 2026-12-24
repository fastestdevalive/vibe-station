import { describe, expect, it } from "vitest";
import type { Mode } from "@/api/types";
import { resolveDefaultSetup } from "./useAgentSetup";

const mode = (id: string, cli: Mode["cli"]): Mode => ({ id, name: id, cli, context: "" });
const modes = [mode("m1", "claude"), mode("m2", "cursor")];
const cliIds = ["claude", "cursor"];
const last = { cli: "cursor", model: "x", modeId: "" };

describe("resolveDefaultSetup", () => {
  it("orders Vibe/preferred > last used > lastModeId > first mode > first CLI", () => {
    const preferred = { cli: "claude", model: "opus", modeId: "" };
    expect(resolveDefaultSetup({ preferred, last, lastModeId: "m2", modes, cliIds })).toEqual(preferred);
    expect(resolveDefaultSetup({ last, lastModeId: "m1", modes, cliIds })).toEqual(last);
    expect(resolveDefaultSetup({ lastModeId: "m2", modes, cliIds }).modeId).toBe("m2");
    expect(resolveDefaultSetup({ modes, cliIds }).modeId).toBe("m1");
    expect(resolveDefaultSetup({ modes: [], cliIds })).toEqual({ cli: "claude", model: "", modeId: "" });
  });

  it("ignores a remembered mode or CLI that no longer exists", () => {
    expect(resolveDefaultSetup({ last: { cli: "cursor", model: "x", modeId: "gone" }, modes, cliIds }).modeId).toBe("m1");
    expect(resolveDefaultSetup({ last: { cli: "gone", model: "x", modeId: "" }, modes, cliIds }).cli).toBe("claude");
    // A remembered mode wins over a remembered CLI that no longer matches it.
    expect(resolveDefaultSetup({ last: { cli: "claude", model: "", modeId: "m2" }, modes, cliIds }).cli).toBe("cursor");
  });
});
