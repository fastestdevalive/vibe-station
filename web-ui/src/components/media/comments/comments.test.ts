import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentThread } from "@/api/types";
import { videoLocation } from "@/lib/videoFile";
import { contentBox, fromRegion, toRegion } from "./contentBox";
import { nextThreadAtMark, stepThread, timelineMarks } from "./timelineMarks";
import { createVideoSurface } from "./videoSurface";

function thread(number: number, timeMs: number, over: Partial<CommentThread> & { by?: string; draft?: boolean } = {}): CommentThread {
  const { by = "user", draft = false, ...rest } = over;
  return {
    id: `t${number}`,
    number,
    key: "a.mp4",
    target: { kind: "video", key: "a.mp4", timeMs },
    messages: [{ id: `m${number}`, author: by, text: "", state: draft ? "draft" : "sent", createdAt: "", updatedAt: "" }],
    ...rest,
  } as CommentThread;
}

describe("contentBox", () => {
  const picture = { width: 1600, height: 900 };

  it("keeps a point on the same spot of the picture through resize, letterbox and pillarbox", () => {
    const wide = contentBox({ left: 0, top: 0, width: 800, height: 450 }, picture);
    const point = toRegion({ left: 200, top: 90, width: 0, height: 0 }, wide, true);
    expect(point).toEqual({ x: 0.25, y: 0.2 });
    const tall = contentBox({ left: 10, top: 0, width: 400, height: 400 }, picture); // bars above and below
    expect(fromRegion(point, tall)).toEqual({ left: 110, top: 87.5 + 45, width: 0, height: 0 });
    const short = contentBox({ left: 0, top: 0, width: 1000, height: 225 }, picture); // bars left and right
    expect(fromRegion(point, short)).toEqual({ left: 300 + 100, top: 45, width: 0, height: 0 });
  });

  it("clamps a box dragged past the picture", () => {
    const box = { left: 0, top: 0, width: 100, height: 100 };
    expect(toRegion({ left: -20, top: 50, width: 70, height: 100 }, box, false)).toEqual({ x: 0, y: 0.5, w: 0.5, h: 0.5 });
  });
});

describe("timelineMarks", () => {
  const sent = thread(1, 10_000);
  const draft = thread(2, 10_000, { draft: true });
  const replied = thread(3, 11_000, { by: "agent-1" });
  const resolved = thread(4, 50_000, { resolvedAt: "x" });
  const all = [resolved, replied, draft, sent];

  it("merges marks closer than the gap and shows the most urgent state and a count", () => {
    const marks = timelineMarks(all, 100, 1000, 26);
    expect(marks.map((m) => [m.state, m.count, m.lead.number])).toEqual([["replied", 3, 3], ["resolved", 1, 4]]);
    expect(timelineMarks(all, 100, 10_000, 26)).toHaveLength(3);
    expect(timelineMarks([sent, draft], 100, 1000, 26)[0]!.state).toBe("draft");
  });

  it("clicking again steps through a mark's times; [ and ] walk all comments", () => {
    const mark = timelineMarks(all, 100, 1000, 26)[0]!;
    expect(nextThreadAtMark(mark, null, 0).id).toBe("t1");
    expect(nextThreadAtMark(mark, "t1", 10).id).toBe("t3");
    expect(nextThreadAtMark(mark, "t1", 40).id).toBe("t1");
    expect(stepThread(all, null, 10.5, 1)?.id).toBe("t3");
    expect(stepThread(all, null, 10.5, -1)?.id).toBe("t2");
    expect(stepThread(all, "t4", 0, 1)?.id).toBe("t1");
  });
});

describe("videoSurface", () => {
  afterEach(() => vi.useRealTimers());

  function setup({ readyState = 4, width = 1600 } = {}) {
    const host = document.createElement("div");
    const video = document.createElement("video");
    host.append(video);
    const state = { currentTime: 12.44, readyState };
    Object.defineProperties(video, {
      currentTime: { get: () => state.currentTime, set: (t: number) => (state.currentTime = t) },
      readyState: { get: () => state.readyState },
      videoWidth: { get: () => width },
      videoHeight: { get: () => 900 },
    });
    video.getBoundingClientRect = () => new DOMRect(0, 0, 800, 450);
    video.pause = vi.fn();
    const load = vi.fn();
    const location = videoLocation("/repo/demo/a.mp4", { root: "/repo" });
    const surface = createVideoSurface({ ...location, host: () => host, video: () => video, currentTime: () => state.currentTime, load, seek: (s) => (state.currentTime = s) });
    return { surface, video, state, load };
  }

  it("targets the frame with the file's key, and finds it again only near its time", () => {
    const { surface, state } = setup();
    expect(videoLocation("demo/a.mp4")).toEqual(videoLocation("/repo/demo/a.mp4", { root: "/repo" }));
    const target = surface.targetFor({ rect: new DOMRect(400, 225, 0, 0), point: true });
    expect(target).toEqual({ kind: "video", key: "demo/a.mp4", pathKind: "repo", timeMs: 12_440, region: { x: 0.5, y: 0.5 }, size: { w: 1600, h: 900 } });
    const at = { target } as CommentThread;
    expect(surface.rectOf(at)).toMatchObject({ x: 400, y: 225, width: 0 });
    state.currentTime = 13;
    expect(surface.rectOf(at)).toBeNull();
    surface.reveal(at);
    expect(state.currentTime).toBe(12.44);
  });

  it("refuses a target when nothing has loaded", () => {
    const { surface } = setup({ readyState: 0, width: 0 });
    expect(() => surface.targetFor({ rect: new DOMRect(400, 225, 0, 0), point: true })).toThrow();
  });

  it("freeze snaps to 0.1 s and waits for the frame; capture gives null until then", async () => {
    vi.useFakeTimers();
    const { surface, video, state, load } = setup({ readyState: 1 });
    const early = surface.capture!();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await early).toBeNull();
    state.currentTime = 12.44;
    load.mockClear();
    let done = false;
    const frozen = surface.freeze!().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect([state.currentTime, done, load.mock.calls.length]).toEqual([12.4, false, 1]);
    state.readyState = 4;
    video.dispatchEvent(new Event("seeked"));
    await frozen;
    expect(done).toBe(true);
  });
});
