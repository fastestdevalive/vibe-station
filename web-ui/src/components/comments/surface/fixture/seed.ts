import { createMockApi } from "@/api/mock";
import { FIXTURE_ELEMENTS, FIXTURE_KEY, FIXTURE_SIZE } from "./fixtureSurface";

export const FIXTURE_SESSION = "sess-fixture";
export type FixtureApi = ReturnType<typeof createMockApi>;

const target = (id: string) => {
  const e = FIXTURE_ELEMENTS.find((x) => x.id === id)!;
  return {
    kind: "page" as const,
    key: FIXTURE_KEY,
    element: { id: e.id, role: e.role, name: e.name },
    region: { x: e.x / FIXTURE_SIZE.w, y: e.y / FIXTURE_SIZE.h, w: e.w / FIXTURE_SIZE.w, h: e.h / FIXTURE_SIZE.h },
  };
};

/** An api whose one Rich Chat agent the drafts attach to. */
export function createFixtureApi(scopeId = "wt-1", sessionId = FIXTURE_SESSION) {
  return createMockApi({
    sessions: [
      {
        id: sessionId,
        worktreeId: scopeId,
        projectId: "proj-a",
        modeId: "mode-1",
        type: "agent",
        channel: "json",
        isMain: true,
        state: "idle",
        lifecycleState: "idle",
        tmuxName: sessionId,
        createdAt: new Date().toISOString(),
      },
    ],
  });
}

/** One of each pin, through the mock's send and agent-reply hooks: replied, not sent, resolved. */
export async function seedFixture(api: FixtureApi, scopeId = "wt-1", sessionId = FIXTURE_SESSION) {
  const make = (id: string, el: string, text: string) =>
    api.createCommentThread(scopeId, "worktree", { id, target: target(el), text });
  await make("fx-1", "tz", "Show the city list as you type.");
  await make("fx-3", "export", "Move this under the title.");
  const comments = api.__commentThreads.send(sessionId, ["fx-1", "fx-3"], "turn-1");
  api.__commentThreads.agentReply("fx-1", sessionId, "Cities only, or time zone names like CET as well?", { turnId: "turn-1" });
  api.__commentThreads.agentReply("fx-3", sessionId, "Moved it.", { turnId: "turn-1", resolve: true });
  await make("fx-2", "save", "Say “Saved” after it worked.");
  return { comments, turnId: "turn-1" };
}
