import { describe, expect, it } from "vitest";
import {
  initialToolsPane,
  motionFor,
  toolsCause,
  toolsMotionView,
  toolsPaneReducer,
  toolsShape,
  type ToolsCause,
  type ToolsMotionKind,
  type ToolsPaneInputs,
  type ToolsPaneState,
  type ToolsShape,
} from "./toolsPaneMachine";

const SHAPES: ToolsShape[] = ["closed", "empty", "list", "content", "both"];
const CAUSES: ToolsCause[] = ["pane-toggle", "list-toggle", "list-dock", "content", "snap"];

/** The full expected table: every (from, to, cause) that animates, and with what. Everything else snaps. */
function expected(from: ToolsShape, to: ToolsShape, cause: ToolsCause): ToolsMotionKind | null {
  const pair = (a: ToolsShape, b: ToolsShape) => (from === a && to === b) || (from === b && to === a);
  if (cause === "pane-toggle") return from !== to && (from === "closed" || to === "closed") ? "pane" : null;
  if (cause === "list-toggle") return pair("empty", "list") ? "pane" : pair("content", "both") ? "list" : null;
  if (cause === "list-dock") return from === "both" && to === "both" ? "list" : null;
  if (cause === "content") return pair("list", "both") || pair("empty", "content") ? "content" : null;
  return null;
}

const view = (shape: ToolsShape, cause: ToolsCause) => ({ type: "VIEW" as const, shape, cause });

describe("toolsPaneMachine: transition table", () => {
  for (const cause of CAUSES) {
    for (const from of SHAPES) {
      for (const to of SHAPES) {
        const want = expected(from, to, cause);
        it(`${from} -> ${to} (${cause}): ${want ?? "snap"}`, () => {
          expect(motionFor(from, to, cause)).toBe(want);
          const next = toolsPaneReducer(initialToolsPane(from), view(to, cause));
          expect(next.shape).toBe(to);
          expect(next.motion?.kind ?? null).toBe(want);
          if (want) expect(next.motion).toMatchObject({ from, to });
        });
      }
    }
  }
});

describe("toolsPaneMachine: reducer", () => {
  it("an interrupt is the next transition: it reverses from the current target, with a new seq", () => {
    let s = toolsPaneReducer(initialToolsPane("list"), view("both", "content"));
    expect(s.motion).toMatchObject({ kind: "content", from: "list", to: "both", seq: 1 });
    s = toolsPaneReducer(s, view("list", "content"));
    expect(s.motion).toMatchObject({ kind: "content", from: "both", to: "list", seq: 2 });
    // A pane toggle mid content motion takes over.
    s = toolsPaneReducer(s, view("closed", "pane-toggle"));
    expect(s.motion).toMatchObject({ kind: "pane", from: "list", to: "closed", seq: 3 });
  });

  it("a snap ends a running motion; a snap with nothing running and no change is a no-op", () => {
    const running = toolsPaneReducer(initialToolsPane("list"), view("both", "content"));
    expect(toolsPaneReducer(running, view("both", "snap"))).toMatchObject({ shape: "both", motion: null });
    const idle = initialToolsPane("both");
    expect(toolsPaneReducer(idle, view("both", "snap"))).toBe(idle);
  });

  it("an unlisted same-shape change keeps a running motion", () => {
    const running = toolsPaneReducer(initialToolsPane("list"), view("both", "content"));
    expect(toolsPaneReducer(running, view("both", "list-toggle"))).toBe(running);
  });

  it("SLIDE_DONE ends only the motion it was started for", () => {
    const s = toolsPaneReducer(initialToolsPane("list"), view("both", "content"));
    expect(toolsPaneReducer(s, { type: "SLIDE_DONE", seq: 0 })).toBe(s);
    expect(toolsPaneReducer(s, { type: "SLIDE_DONE", seq: 1 }).motion).toBeNull();
  });

  it("a drag ends a running motion and snaps every change until it ends", () => {
    let s: ToolsPaneState = toolsPaneReducer(initialToolsPane("list"), view("both", "content"));
    s = toolsPaneReducer(s, { type: "DRAG_START" });
    expect(s).toMatchObject({ dragging: true, motion: null, shape: "both" });
    s = toolsPaneReducer(s, view("list", "content"));
    expect(s).toMatchObject({ shape: "list", motion: null });
    s = toolsPaneReducer(s, { type: "DRAG_END" });
    s = toolsPaneReducer(s, view("both", "content"));
    expect(s.motion?.kind).toBe("content");
  });
});

describe("toolsPaneMachine: what a motion asks of the DOM", () => {
  const motion = (from: ToolsShape, to: ToolsShape, cause: ToolsCause) =>
    toolsMotionView(toolsPaneReducer(initialToolsPane(from), view(to, cause)));

  it.each([
    ["both", "list", "content", { kind: "content", anchor: "far", holdContent: true, holdList: false, holdPane: false }],
    ["list", "both", "content", { kind: "content", anchor: "far", holdContent: false, holdList: false, holdPane: false }],
    ["content", "empty", "content", { kind: "content", anchor: "far", holdContent: true }],
    ["both", "content", "list-toggle", { kind: "list", anchor: null, holdList: true }],
    ["content", "both", "list-toggle", { kind: "list", anchor: null, holdList: false }],
    ["list", "empty", "list-toggle", { kind: "pane", anchor: "near", holdList: true, holdPane: false }],
    ["both", "closed", "pane-toggle", { kind: "pane", anchor: "near", holdPane: true, holdList: false }],
    ["closed", "list", "pane-toggle", { kind: "pane", anchor: "near", holdPane: false }],
  ] as [ToolsShape, ToolsShape, ToolsCause, object][])("%s -> %s (%s)", (from, to, cause, want) => {
    expect(motion(from, to, cause)).toMatchObject(want);
  });

  it("no motion: nothing held, no anchor", () => {
    expect(toolsMotionView(initialToolsPane("both"))).toEqual({
      kind: null,
      holdPane: false,
      holdList: false,
      holdContent: false,
      anchor: null,
    });
  });
});

describe("toolsPaneMachine: causes and shapes", () => {
  const base: ToolsPaneInputs = { open: true, list: true, content: false, dock: "side", key: "wt|files", frame: "h" };

  it.each([
    ["nothing", {}, null, null],
    ["context / tab", { key: "wt2|files", content: true }, "files", "snap"],
    ["orientation / phone / fullscreen", { frame: "v", open: false }, "split", "snap"],
    ["pane toggle", { open: false }, "split", "pane-toggle"],
    ["pane change without a toggle (restore)", { open: false }, null, "snap"],
    ["list toggle", { list: false }, "files", "list-toggle"],
    ["list change without a toggle", { list: false }, null, "snap"],
    ["list docking toggle", { dock: "stacked" }, "files", "list-dock"],
    ["list docking without a toggle", { dock: "stacked" }, null, "snap"],
    ["content coming (no toggle needed)", { content: true }, null, "content"],
  ] as [string, Partial<ToolsPaneInputs>, "split" | "files" | null, ToolsCause | null][])(
    "%s",
    (_n, patch, intent, want) => {
      expect(toolsCause(base, { ...base, ...patch }, intent)).toBe(want);
    },
  );

  it("shapes", () => {
    expect(toolsShape(false, true, true)).toBe("closed");
    expect(toolsShape(true, false, false)).toBe("empty");
    expect(toolsShape(true, true, false)).toBe("list");
    expect(toolsShape(true, false, true)).toBe("content");
    expect(toolsShape(true, true, true)).toBe("both");
  });
});
