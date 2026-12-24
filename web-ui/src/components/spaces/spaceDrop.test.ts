import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { Session, Space } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useSpacesStore } from "@/store/spacesStore";
import { findDropHandler } from "@/components/dnd/types";
import { planSpaceDrop, registerSpaceDrops, reorderedIds } from "./spaceDrop";

const agent = (id: string) => ({ id, name: id, type: "agent", state: "idle", worktreeId: "wt", projectId: "p" }) as Session;
const row = (id: string, sessionId: string, position: number) => ({ id, kind: "session" as const, sessionId, position, addedAt: "" });
const space = { id: "s", name: "Ship", rev: 1, members: [row("m1", "a", 1), row("m2", "b", 2)] } as unknown as Space;
const none = { shift: false, alt: false };

describe("drop onto a space", () => {
  beforeEach(() => {
    useServerStore.setState({ sessions: [agent("a"), agent("b"), agent("c")] });
    useSpacesStore.setState({ spaces: [space], loaded: true });
  });

  it("refuses a project and an agent already there, and offers the worktree with ⇧", () => {
    expect(planSpaceDrop({ kind: "project", projectId: "p" }, "s", none).ok).toBe(false);
    expect(planSpaceDrop({ kind: "session", sessionId: "a" }, "s", none)).toMatchObject({ ok: false, label: "a is already in Ship." });
    expect(planSpaceDrop({ kind: "session", sessionId: "c" }, "s", none).label).toContain("⇧ whole worktree: 3 agents");
    expect(planSpaceDrop({ kind: "session", sessionId: "a" }, "s", { shift: true, alt: false }).ok).toBe(true);
  });

  it("reorders members, and says nothing changed when dropped where it was", () => {
    expect(reorderedIds("s", "m2", "m1", "before")).toEqual(["m2", "m1"]);
    expect(reorderedIds("s", "m1", "m2", "before")).toBeNull();
  });

  it("is reachable from the drag registry: a sidebar agent dropped on a space row joins it", async () => {
    const addSpaceMember = vi.fn(async () => ({ already: false, absorbed: [], member: row("m3", "c", 3) }));
    const off = registerSpaceDrops({ addSpaceMember } as unknown as ApiInstance);
    const source = { kind: "session", sessionId: "c", list: "sb:projects" } as const;
    const target = { kind: "space", spaceId: "s" } as const;
    findDropHandler(source, target)!.onDrop(source, target, none);
    await vi.waitFor(() => expect(addSpaceMember).toHaveBeenCalledWith("s", expect.objectContaining({ kind: "session", sessionId: "c" })));
    off();
    expect(findDropHandler(source, target)).toBeNull();
  });
});
