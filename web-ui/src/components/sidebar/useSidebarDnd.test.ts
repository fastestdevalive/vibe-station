import { describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { BaseOrderBody, Folder, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";
import { applySidebarDrop, type SidebarDndData } from "./useSidebarDnd";

const worktree = (id: string, sortOrder: number) => ({ id, projectId: "p1", sortOrder }) as Worktree;
const folder = (dir: string, sortOrder: number | null): Folder => ({
  baseKind: "project",
  baseId: "p1",
  dir,
  hiddenAt: null,
  pinnedAt: null,
  sortOrder,
  sessionCount: 1,
  submodule: false,
  missing: false,
});

describe("applySidebarDrop in a project list", () => {
  it("reorders a nested folder among worktrees and folders of every depth", () => {
    const worktrees = [worktree("w1", 0), worktree("w2", 1)];
    useServerStore.setState({ worktrees });
    useFoldersStore.getState().setFolders("project", "p1", [folder("a", 2), folder("pkg/two", null)]);
    const putProjectBaseOrder = vi.fn((_id: string, _body: BaseOrderBody) => Promise.resolve({ ok: true }));
    const data = {
      api: { putProjectBaseOrder } as unknown as ApiInstance,
      worktrees,
      projectItems: () => worktrees.map((w) => ({ id: w.id, sortOrder: w.sortOrder, kind: "worktree" as const })),
    } as unknown as SidebarDndData;

    applySidebarDrop(
      data,
      { kind: "folder", baseKind: "project", baseId: "p1", dir: "pkg/two", list: "sb:wt:p1" },
      { kind: "worktree", worktreeId: "w2", list: "sb:wt:p1" },
      "before",
    );

    expect(putProjectBaseOrder).toHaveBeenCalledWith("p1", { keys: ["w:w1", "d:pkg/two", "w:w2", "d:a"] });
    const orderOfWorktree = (id: string) => useServerStore.getState().worktrees.find((w) => w.id === id)!.sortOrder!;
    const orderOfFolder = (dir: string) =>
      useFoldersStore.getState().byBase[folderListKey("project", "p1")]!.find((f) => f.dir === dir)!.sortOrder!;
    const stored = [orderOfWorktree("w1"), orderOfFolder("pkg/two"), orderOfWorktree("w2"), orderOfFolder("a")];
    expect(stored).toEqual([0, 1, 2, 3]);
  });
});
