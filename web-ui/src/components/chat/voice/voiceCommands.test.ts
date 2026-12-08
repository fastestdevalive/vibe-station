import { describe, expect, it, vi } from "vitest";
import type { Mode, Session } from "@/api/types";
import {
  describeVoiceCommand,
  interpretVoiceTranscript,
  resolveVoiceAgentMode,
  startVoiceAgent,
  type VoiceAgentApi,
} from "./voiceCommands";

function mode(id: string, name: string, cli: string): Mode {
  return { id, name, cli, context: "test" };
}

describe("interpretVoiceTranscript skill invocations", () => {
  it.each([
    ["use skill sdlc", "/sdlc"],
    ["Use skill sdlc", "/sdlc"],
    ["use skill SDLC", "/sdlc"],
    ["use skill sdlc.", "/sdlc"],
    ["please use skill sdlc", "/sdlc"],
    ["use the sdlc skill", "/sdlc"],
    ["use the skill sdlc", "/sdlc"],
    ["slash sdlc", "/sdlc"],
  ])("%s → %s", (raw, expected) => {
    const command = interpretVoiceTranscript(raw);
    expect(command.kind).toBe("skill");
    if (command.kind === "skill") {
      expect(command.skill).toBe("sdlc");
      expect(command.text).toBe(expected);
    }
  });

  it("leaves plain dictation alone", () => {
    expect(interpretVoiceTranscript("the agent failed the test")).toEqual({
      kind: "dictation",
      text: "the agent failed the test",
    });
  });
});

describe("interpretVoiceTranscript agent creation", () => {
  it.each([
    ["create an agent", []],
    ["create a muse agent", ["muse"]],
    ["create a muse ember agent", ["muse", "ember"]],
    ["agent create ember muse", ["ember", "muse"]],
    ["please create a muse ember agent.", ["muse", "ember"]],
    ["start an ember agent", ["ember"]],
    ["spin up a new muse agent", ["muse"]],
    ["launch a wonder agent", ["wonder"]],
  ])("%s → hints %j", (raw, hints) => {
    const command = interpretVoiceTranscript(raw);
    expect(command.kind).toBe("create-agent");
    if (command.kind === "create-agent") expect(command.hints).toEqual(hints);
  });

  it("does not treat agent mentions without a verb as commands", () => {
    expect(interpretVoiceTranscript("ask the agent").kind).toBe("dictation");
    expect(interpretVoiceTranscript("agent orange").kind).toBe("dictation");
  });
});

describe("resolveVoiceAgentMode", () => {
  const modes = [
    mode("m-spark", "muse-spark", "muse"),
    mode("m-wonder", "muse-wonder", "muse"),
    mode("m-ember", "muse-ember", "muse"),
    mode("o-qwen", "Qwen OpenCode", "opencode"),
  ];

  it("resolves cli + name hints to muse-ember", () => {
    expect(resolveVoiceAgentMode(modes, ["muse", "ember"])?.id).toBe("m-ember");
  });

  it("resolves the reversed word order too", () => {
    expect(resolveVoiceAgentMode(modes, ["ember", "muse"])?.id).toBe("m-ember");
  });

  it("resolves a bare cli hint to the first mode with that cli", () => {
    expect(resolveVoiceAgentMode(modes, ["muse"])?.id).toBe("m-spark");
  });

  it("falls back to the first mode when there are no hints", () => {
    expect(resolveVoiceAgentMode(modes, [])?.id).toBe("m-spark");
  });

  it("returns null when hints match nothing", () => {
    expect(resolveVoiceAgentMode(modes, ["nope"])).toBeNull();
  });
});

describe("describeVoiceCommand", () => {
  it("renders both command kinds", () => {
    expect(describeVoiceCommand({ kind: "skill", skill: "sdlc", text: "/sdlc" })).toBe("/sdlc");
    expect(describeVoiceCommand({ kind: "create-agent", hints: ["muse", "ember"], text: "" })).toBe(
      "muse ember agent",
    );
  });
});

describe("startVoiceAgent", () => {
  const ember = mode("m-ember", "muse-ember", "muse");
  const session = {
    id: "s1",
    worktreeId: "wt-1",
    projectId: "p1",
  } as Session;

  function apiWith(current: Session | undefined): VoiceAgentApi & {
    createSession: ReturnType<typeof vi.fn>;
    createDirectSession: ReturnType<typeof vi.fn>;
  } {
    return {
      listModes: vi.fn().mockResolvedValue([mode("m-spark", "muse-spark", "muse"), ember]),
      listSessions: vi.fn().mockResolvedValue(current ? [current] : []),
      createSession: vi.fn().mockResolvedValue({ id: "new" }),
      createDirectSession: vi.fn().mockResolvedValue({ id: "new-direct" }),
    };
  }

  it("creates a worktree session for the resolved mode", async () => {
    const api = apiWith(session);
    const result = await startVoiceAgent(api, "s1", {
      kind: "create-agent",
      hints: ["muse", "ember"],
      text: "Create muse ember agent",
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mode.id).toBe("m-ember");
    expect(api.createSession).toHaveBeenCalledWith({ worktreeId: "wt-1", modeId: "m-ember", type: "agent" });
    expect(api.createDirectSession).not.toHaveBeenCalled();
  });

  it("creates a direct session when the speaker has no worktree", async () => {
    const api = apiWith({ ...session, worktreeId: null });
    const result = await startVoiceAgent(api, "s1", {
      kind: "create-agent",
      hints: ["ember"],
      text: "Create ember agent",
    });
    expect(result.ok).toBe(true);
    expect(api.createDirectSession).toHaveBeenCalledWith({
      target: "direct",
      projectId: "p1",
      type: "agent",
      modeId: "m-ember",
    });
  });

  it("reports instead of starting the wrong agent", async () => {
    const api = apiWith(session);
    const result = await startVoiceAgent(api, "s1", {
      kind: "create-agent",
      hints: ["nope"],
      text: "Create nope agent",
    });
    expect(result).toEqual({ ok: false, reason: 'no mode matches "nope"' });
    expect(api.createSession).not.toHaveBeenCalled();
  });
});
