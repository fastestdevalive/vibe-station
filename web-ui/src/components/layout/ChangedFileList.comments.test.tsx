import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { ChangedPathEntry } from "@/api/types";
import { listResponse, makeThread } from "@/components/comments/testThreads";
import { useCommentStore } from "@/components/comments/data/useCommentStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { ChangedFileList } from "./ChangedFileList";

const ENTRIES: ChangedPathEntry[] = [
  { path: "src/App.tsx", status: "M", insertions: 18, deletions: 9 },
  { path: "src/main.tsx", status: "M" },
];

describe("ChangedFileList pin chips (5.8, 5.T10)", () => {
  beforeEach(() => {
    useCommentStore.getState().reset();
    useWorkspaceStore.setState({ activeWorktreeId: "wt-1", activeFilePath: null });
  });

  const at = (id: string, number: number, path: string) => makeThread({ id, number, target: { path } });
  const seed = (...threads: ReturnType<typeof makeThread>[]) => useCommentStore.getState().replace("wt-1", "worktree", listResponse(threads));

  it("shows a count chip left of the +/- stat per file, hidden at 0", () => {
    seed(at("a", 1, "src/App.tsx"), at("b", 2, "src/App.tsx"), at("c", 3, "other.ts"), { ...at("d", 4, "src/App.tsx"), resolvedAt: "2026-01-02T00:00:00.000Z" });
    render(<ChangedFileList scopeId="wt-1" entries={ENTRIES} />);
    const chip = screen.getByRole("img", { name: "2 comments" });
    expect(chip).toHaveAttribute("data-count", "2");
    expect(chip).toHaveTextContent("2");
    expect(chip.querySelector("svg")).not.toBeNull();
    const row = chip.closest('[role="treeitem"]')!;
    expect(row).toHaveAttribute("aria-label", "src/App.tsx");
    // left of the +/- numbers
    expect(chip.compareDocumentPosition(row.querySelector(".changed-file-list-file__loc")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("img", { name: /comment/ })).toHaveLength(1);
  });

  it("singular label, live update, and none in the controlled (commit) view", () => {
    seed(at("a", 1, "src/main.tsx"));
    const { rerender } = render(<ChangedFileList scopeId="wt-1" entries={ENTRIES} />);
    expect(screen.getByRole("img", { name: "1 comment" })).toBeInTheDocument();
    act(() => useCommentStore.getState().applyChanged({ scopeId: "wt-1", upserted: [], deleted: ["a"] }));
    expect(screen.queryByRole("img", { name: /comment/ })).not.toBeInTheDocument();
    act(() => useCommentStore.getState().upsertThread(at("z", 2, "src/main.tsx")));
    expect(screen.getByRole("img", { name: "1 comment" })).toBeInTheDocument();
    rerender(<ChangedFileList scopeId="wt-1" entries={ENTRIES} controlled={{ activePath: null, onSelect: () => {} }} />);
    expect(screen.queryByRole("img", { name: /comment/ })).not.toBeInTheDocument();
  });
});
