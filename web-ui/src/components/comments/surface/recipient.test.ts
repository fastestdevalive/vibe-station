import { describe, expect, it } from "vitest";
import type { CommentThread, Session } from "@/api/types";
import type { AgentRow } from "../data/agentRows";
import { likelyRecipient } from "./recipient";

const session = (id: string, extra: Partial<Session> = {}) => ({ id, ...extra }) as Session;
const rows = ["main", "term", "other"].map((id) => ({ id }) as AgentRow);
const sessions = [
  session("main", { isMain: true }),
  session("term"),
  session("other"),
  session("sub", { parentSessionId: "term" }),
  session("old", { archivedAt: "2026-01-01", supersededBy: "other" }),
];
const thread = (sentTo?: string) => ({ messages: sentTo ? [{ sentTo, sentAt: "2026-01-01" }] : [] }) as unknown as CommentThread;

describe("likelyRecipient", () => {
  const pick = (threads: CommentThread[], maker?: string) => likelyRecipient(threads, maker, sessions, rows)?.id;

  it("takes the last receiver, then the artifact's maker, and never falls back to the main agent", () => {
    expect(pick([thread("term")], "other")).toBe("term");
    expect(pick([thread()], "term")).toBe("term");
    expect(pick([thread()])).toBeUndefined();
  });

  it("follows a reset and a subagent, and skips an agent that is gone", () => {
    expect(pick([thread("old")])).toBe("other");
    expect(pick([thread()], "sub")).toBe("term");
    expect(pick([thread("deleted")])).toBeUndefined();
  });
});
