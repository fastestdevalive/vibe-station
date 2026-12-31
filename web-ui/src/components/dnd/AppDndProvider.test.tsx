import { useDraggable, useDroppable } from "@dnd-kit/core";
import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppDndProvider, dndData, pickTarget, targetAt, useDropZone } from "./AppDndProvider";
import { registerDropHandler, type DragSource, type DropTarget } from "./types";

const row = (id: string, list = "l"): DragSource => ({ kind: "worktree", worktreeId: id, list });
const rowTarget = (id: string, list?: string): DropTarget => ({ kind: "row", row: row(id, list), zone: "inside" });
const RECT = { left: 0, top: 0, width: 100, height: 100 };

const offs: (() => void)[] = [];
afterEach(() => offs.splice(0).forEach((off) => off()));
const allow = (match: (s: DragSource, t: DropTarget) => boolean, onDrop = vi.fn()) => {
  offs.push(registerDropHandler(match, { label: () => "Move here", canDrop: () => true, onDrop }));
  return onDrop;
};

describe("targetAt", () => {
  it("row: top and bottom reorder, the middle nests only where a rule allows it", () => {
    const zone = (y: number) => targetAt(row("a"), rowTarget("b"), RECT, { x: 50, y });
    allow((_s, t) => t.kind === "row" && t.zone !== "inside");
    expect([10, 45, 55, 90].map((y) => zone(y))).toMatchObject(
      ["before", "before", "after", "after"].map((z) => ({ zone: z })),
    );
    allow((_s, t) => t.kind === "row" && t.zone === "inside");
    expect(zone(50)).toMatchObject({ zone: "inside" });
  });

  it("row: an outer edge refused by reorder rules does not fall back to inside", () => {
    allow((_s, t) => t.kind === "row" && t.zone === "inside");
    expect(targetAt(row("a"), rowTarget("b"), RECT, { x: 50, y: 10 })).toMatchObject({ zone: "before" });
    expect(targetAt(row("a"), rowTarget("b"), RECT, { x: 50, y: 90 })).toMatchObject({ zone: "after" });
    expect(targetAt(row("a"), rowTarget("b"), RECT, { x: 50, y: 50 })).toMatchObject({ zone: "inside" });
  });

  it("pane: the nearest edge within a quarter splits, the middle moves in", () => {
    const pane: DropTarget = { kind: "pane", base: { kind: "worktree", id: "w", dir: "" }, groupId: "g", side: "center" };
    const side = (x: number, y: number) => targetAt(row("a"), pane, RECT, { x, y });
    expect(side(10, 40)).toMatchObject({ side: "left" });
    expect(side(60, 95)).toMatchObject({ side: "bottom" });
    expect(side(50, 50)).toMatchObject({ side: "center" });
    // No room at the edges: the whole pane takes an agent. Anything else keeps the refused edge.
    allow((_s, t) => t.kind === "pane" && t.side === "center");
    expect(targetAt({ kind: "session", sessionId: "s" }, pane, RECT, { x: 10, y: 40 })).toMatchObject({ side: "center" });
    expect(side(10, 40)).toMatchObject({ side: "left" });
  });
});

describe("pickTarget", () => {
  const at = (id: string, top: number, list?: string) => ({
    id,
    drop: rowTarget(id, list),
    rect: { left: 0, top, width: 100, height: 20 },
  });

  it("bridges the gap between rows of a list but finds nothing outside it", () => {
    allow((_s, t) => t.kind === "row");
    const rows = [at("b", 0), at("c", 40)];
    expect(pickTarget(row("a"), rows, { x: 10, y: 33 })?.id).toBe("c");
    expect(pickTarget(row("a"), rows, { x: 10, y: 80 })).toBeNull();
  });

  it("ignores targets no rule covers", () => {
    allow((_s, t) => t.kind === "row" && t.row.list === "mine");
    expect(pickTarget(row("a"), [at("b", 0, "other")], { x: 10, y: 10 })).toBeNull();
  });

  it("ranks a same-list row above a wrapping space target, but keeps space above other rows", () => {
    allow((_s, t) => t.kind === "space" || t.kind === "row");
    const space = { id: "sp", drop: { kind: "space", spaceId: "s1" } as DropTarget, rect: { left: 0, top: 0, width: 100, height: 100 } };
    const memberSrc: DragSource = { kind: "space-member", spaceId: "s1", memberId: "m1", list: "sb:space:s1" };
    const sameListMember = {
      id: "m2",
      drop: { kind: "row", row: { kind: "space-member", spaceId: "s1", memberId: "m2", list: "sb:space:s1" }, zone: "inside" } as DropTarget,
      rect: { left: 0, top: 40, width: 100, height: 20 },
    };
    const otherListRow = at("w1", 40, "other");
    expect(pickTarget(memberSrc, [space, sameListMember], { x: 10, y: 50 })?.id).toBe("m2");
    expect(pickTarget(memberSrc, [space, otherListRow], { x: 10, y: 50 })?.id).toBe("sp");
  });
});

function Drag() {
  const { setNodeRef, listeners } = useDraggable({ id: "a", data: dndData({ source: row("a") }) });
  return <div ref={setNodeRef} {...listeners} data-testid="drag" />;
}
function Drop() {
  const { setNodeRef } = useDroppable({ id: "s", data: dndData({ drop: { kind: "space", spaceId: "s1" } }) });
  return <div ref={setNodeRef} data-testid="drop" data-zone={useDropZone("s") ?? ""} />;
}

describe("an agent bar over its pane", () => {
  it("passes what it refuses on to the pane under it", () => {
    const base = { kind: "worktree" as const, id: "w", dir: "" };
    const bar: DropTarget = { kind: "strip", base, groupId: "g", index: 1, bar: true };
    const pane: DropTarget = { kind: "pane", base, groupId: "g", side: "center" };
    const over = [
      { id: "bar", drop: bar, rect: { top: 0, left: 0, width: 100, height: 34 } },
      { id: "pane", drop: pane, rect: { top: 0, left: 0, width: 100, height: 100 } },
    ];
    let takes = false;
    offs.push(
      registerDropHandler((_s, t) => t.kind === "strip" || t.kind === "pane", {
        label: () => "",
        canDrop: (_s, t) => t.kind === "pane" || takes,
        onDrop: () => {},
      }),
    );
    const device: DragSource = { kind: "device", deviceId: "d" };
    expect(pickTarget(device, over, { x: 10, y: 10 })?.id).toBe("pane");
    takes = true;
    expect(pickTarget(device, over, { x: 10, y: 10 })?.id).toBe("bar");
  });
});

describe("AppDndProvider", () => {
  const drag = async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    render(
      <AppDndProvider>
        <Drag />
        <Drop />
      </AppDndProvider>,
    );
    // The jsdom PointerEvent polyfill has no `isPrimary`, which dnd-kit's sensor requires.
    const down = createEvent.pointerDown(screen.getByTestId("drag"), { clientX: 5, clientY: 5, button: 0 });
    Object.defineProperty(down, "isPrimary", { value: true });
    fireEvent(screen.getByTestId("drag"), down);
    fireEvent.pointerMove(document, { clientX: 30, clientY: 30 });
    await act(async () => {});
    fireEvent.pointerMove(document, { clientX: 50, clientY: 50 });
    await act(async () => {});
  };
  afterEach(() => vi.restoreAllMocks());

  it("runs the matching rule on drop and shows its label while over the target", async () => {
    const onDrop = allow((s, t) => s.kind === "worktree" && t.kind === "space");
    await drag();
    expect(screen.getByTestId("drop").dataset.zone).toBe("space");
    expect(screen.getByText("Move here")).toBeTruthy();
    fireEvent.pointerUp(document);
    await act(async () => {});
    expect(onDrop).toHaveBeenCalledWith(row("a"), { kind: "space", spaceId: "s1" }, { shift: false, alt: false });
    expect(screen.queryByText("Move here")).toBeNull();
  });

  it("drops nothing after Escape", async () => {
    const onDrop = allow((_s, t) => t.kind === "space");
    await drag();
    expect(screen.getByText("Move here")).toBeTruthy();
    fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
    await act(async () => {});
    fireEvent.pointerUp(document);
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("calls onRefusedDrop when dropping on a disallowed target", async () => {
    const onDrop = vi.fn();
    const onRefusedDrop = vi.fn();
    offs.push(
      registerDropHandler((_s, t) => t.kind === "space", {
        label: () => "Cannot drop here",
        canDrop: () => false,
        onDrop,
        onRefusedDrop,
      }),
    );
    await drag();
    expect(screen.getByText("Cannot drop here")).toBeTruthy();
    fireEvent.pointerUp(document);
    await act(async () => {});
    expect(onDrop).not.toHaveBeenCalled();
    expect(onRefusedDrop).toHaveBeenCalledWith(row("a"), { kind: "space", spaceId: "s1" }, { shift: false, alt: false });
  });

  it("shows the row name in the floating chip for inlineMove even when over nothing droppable", async () => {
    function InlineDrag() {
      const { setNodeRef, listeners } = useDraggable({
        id: "a",
        data: dndData({ source: row("a"), inlineMove: true, dragLabel: "alpha-wt" }),
      });
      return <div ref={setNodeRef} {...listeners} data-testid="inline-drag" />;
    }
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    render(
      <AppDndProvider>
        <InlineDrag />
      </AppDndProvider>,
    );
    const down = createEvent.pointerDown(screen.getByTestId("inline-drag"), { clientX: 5, clientY: 5, button: 0 });
    Object.defineProperty(down, "isPrimary", { value: true });
    fireEvent(screen.getByTestId("inline-drag"), down);
    fireEvent.pointerMove(document, { clientX: 30, clientY: 30 });
    await act(async () => {});
    fireEvent.pointerMove(document, { clientX: 250, clientY: 250 });
    await act(async () => {});
    expect(screen.getByText("alpha-wt")).toBeTruthy();
    fireEvent.pointerUp(document);
    await act(async () => {});
    expect(screen.queryByText("alpha-wt")).toBeNull();
  });
});
