import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { DraftConfig, Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { createProjectDraft, draftHomePath } from "./projectDraft";

const draft = (draftConfig: Partial<DraftConfig>, projectId: string | null = "p1") =>
  ({ id: "d1", projectId, draftConfig: { entryPoint: "direct", ...draftConfig } }) as unknown as Session;

describe("new-agent drafts", () => {
  beforeEach(() => sessionStorage.clear());

  it("discard returns to the space, the selected worktree, the project, else home", () => {
    expect(draftHomePath(draft({ spaceId: "s1", useWorktree: true }))).toBe("/spaces/s1");
    expect(draftHomePath(draft({ useWorktree: true, worktreeChoice: "existing", existingWorktreeId: "w1" }))).toBe("/worktree/w1");
    expect(draftHomePath(draft({ useWorktree: true, worktreeChoice: "new" }))).toBe("/project/p1");
    expect(draftHomePath(draft({}, null))).toBe("/");
  });

  it("never preselects a worktree for a project that isn't a git repo", async () => {
    useServerStore.setState({ projects: [{ id: "p1", isGit: false } as never] });
    const createDraftSession = vi.fn(async () => ({ id: "d1", projectId: "p1" }));
    await createProjectDraft({ createDraftSession } as unknown as ApiInstance, "p1", { useWorktree: true });
    expect(createDraftSession).toHaveBeenCalledWith(
      expect.objectContaining({ draftConfig: { entryPoint: "direct", channel: "json", useWorktree: false } }),
    );
  });

  it("remembers folder drafts across a reload", async () => {
    sessionStorage.setItem("vst-folder-pick-drafts", JSON.stringify(["d9"]));
    vi.resetModules();
    const reloaded = await import("./projectDraft");
    expect(reloaded.useFolderPickDrafts.getState().ids.has("d9")).toBe(true);
  });
});
