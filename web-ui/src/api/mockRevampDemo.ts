/** Dev-mock data that makes Spaces, Vibes, folders and unread reachable without creating anything. */
import type { createMockApi } from "./mock";
import type { Session } from "./types";

export function seedRevampDemo(
  api: ReturnType<typeof createMockApi>,
  sessions: Session[],
  addSession: (s: Session) => void,
): void {
  const main = sessions.find((s) => s.id === "sess-wt3-main");
  if (main) {
    main.lastTurnEndedAt = new Date().toISOString();
    addSession({ ...main, id: "sess-wt3-pkg", name: "pkg-agent", dir: "pkg", isMain: false, sortOrder: 2 });
  }
  void (async () => {
    await api.createSpace({
      name: "Release train",
      icon: "rocket",
      members: [
        { kind: "session", sessionId: "sess-main" },
        { kind: "worktree", baseKind: "worktree", baseId: "wt-3" },
      ],
    });
    const vibe = await api.createVibe({ name: "Research", icon: "scholar", defaultCli: "claude" });
    await api.putVibeAbout(vibe.id, "Reads papers and keeps notes.");
    await api.addVibeMemory(vibe.id, "Prefers short summaries.");
    await api.createVibeChat({ vibeId: vibe.id });
  })();
}
