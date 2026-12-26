import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { useUnfinishedStore } from "@/components/comments/data/unfinished";
import { useCommentStore } from "@/components/comments/data/useCommentStore";
import { useCommentsListStore } from "@/components/comments/data/useCommentsListStore";
import { CommentsPanel } from "@/components/comments/list/CommentsPanel";
import { jumpToComment } from "@/components/comments/surface";
import { useWorkspaceStore } from "@/hooks/useStore";
import { videoLocation } from "@/lib/videoFile";
import { CommentableVideo } from "./CommentableVideo";
import "./videoJump";
import { SETTLE_MS } from "../useVideoFileChanged";

/** What the fake `<video>` reports. */
const media = { length: 100, width: 1600 };

beforeEach(() => {
  useCommentStore.getState().reset();
  useCommentsListStore.setState({ byScope: {} });
  localStorage.clear();
  useUnfinishedStore.setState({ items: [] });
  // jsdom has no media: give the element a picture, a playhead and a box on screen.
  const times = new WeakMap<HTMLMediaElement, number>();
  media.length = 100;
  media.width = 1600;
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(function (this: HTMLMediaElement) {
    return times.get(this) ?? 0;
  });
  vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (this: HTMLMediaElement, t: number) {
    times.set(this, Math.min(t, media.length));
    this.dispatchEvent(new Event("seeking"));
    this.dispatchEvent(new Event("seeked"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(100);
  vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockImplementation(() => media.width);
  vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(900);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 450));
});
afterEach(() => vi.restoreAllMocks());

describe("video comments", () => {
  it("comment on a frame, seek away, select the mark, the pin returns", async () => {
    const api = createMockApi();
    const bar = document.body.appendChild(document.createElement("div"));
    const { container } = render(
      <CommentableVideo variant="tab" barSlot={bar} api={api} scope="worktree" scopeId="wt-1" location={videoLocation("demo/a.mp4")} />,
    );
    const video = container.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    act(() => void (video.currentTime = 12.4));
    fireEvent.timeUpdate(video);

    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const picture = container.querySelector(".cm-layer__catch")!;
    fireEvent.pointerDown(picture, { button: 0, clientX: 400, clientY: 225 });
    await act(async () => void fireEvent.pointerUp(picture, { button: 0, clientX: 400, clientY: 225 }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Label is cut off" } });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Add comment" })));

    const pin = () => screen.queryByRole("button", { name: /Comment 1, open: Label is cut off/ });
    expect(pin()).toBeTruthy();
    const listed = await api.listCommentThreads("wt-1", "worktree", { key: "demo/a.mp4" });
    expect(listed.threads[0]!.target).toMatchObject({ kind: "video", timeMs: 12_400, region: { x: 0.5, y: 0.5 } });

    fireEvent.keyDown(container.querySelector(".video-player")!, { key: "ArrowRight" });
    expect(pin()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "0:12.4, 1 comment" }));
    expect(video.currentTime).toBe(12.4);
    expect(pin()).toBeTruthy();
    bar.remove();
  });

  it("a slow save keeps newer text, and adding again updates the same comment", async () => {
    const api = createMockApi();
    const create = api.createCommentThread.bind(api);
    let arrive = () => undefined as void;
    const spy = vi.spyOn(api, "createCommentThread").mockImplementationOnce(
      (...args) => new Promise((resolve) => (arrive = () => void create(...args).then(resolve))),
    );
    const { container } = render(<CommentableVideo variant="chat" api={api} scope="worktree" scopeId="wt-1" location={videoLocation("demo/b.mp4")} />);
    fireEvent.loadedMetadata(container.querySelector("video")!);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const picture = container.querySelector(".cm-layer__catch")!;
    fireEvent.pointerDown(picture, { button: 0, clientX: 400, clientY: 225 });
    await act(async () => void fireEvent.pointerUp(picture, { button: 0, clientX: 400, clientY: 225 }));

    const type = async (value: string) => fireEvent.change(await screen.findByRole("textbox"), { target: { value } });
    const add = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "Add comment" })));
    await type("first");
    await add();
    await type("first, and more");
    await act(async () => arrive());
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("first, and more");

    await add();
    expect(screen.queryByRole("textbox")).toBeNull();
    // Saved by then, so the second Add writes its draft rather than creating again.
    expect(spy).toHaveBeenCalledTimes(1);
    const { threads } = await api.listCommentThreads("wt-1", "worktree", { key: "demo/b.mp4" });
    expect(threads.map((t) => t.messages[0]!.text)).toEqual(["first, and more"]);
  });

  it("keyboard: Tab outlines the frame, Enter comments on it, and the list offers Send", async () => {
    const api = createMockApi();
    const bar = document.body.appendChild(document.createElement("div"));
    const { container } = render(
      <CommentableVideo variant="tab" barSlot={bar} api={api} scope="worktree" scopeId="wt-1" location={videoLocation("demo/c.mp4")} />,
    );
    render(<CommentsPanel api={api} scopeId="wt-1" scopeKind="worktree" />);
    fireEvent.loadedMetadata(container.querySelector("video")!);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const picture = container.querySelector(".cm-layer__catch")!;
    await act(async () => void fireEvent.keyDown(picture, { key: "Tab" }));
    await act(async () => void fireEvent.keyDown(picture, { key: "Enter" }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Whole frame" } });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Add comment" })));

    const { threads } = await api.listCommentThreads("wt-1", "worktree", { key: "demo/c.mp4" });
    expect(threads[0]!.target).toMatchObject({ kind: "video", timeMs: 0 });
    expect(threads[0]!.target).not.toHaveProperty("region");
    fireEvent.click(screen.getByRole("button", { name: /comment list/ }));
    expect(screen.getByRole("button", { name: "Attach 1 to…" })).toBeTruthy();
    bar.remove();
  });

  it("a comment card opens the video at its thread; a draft resumed after a reload gets its still again", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: () => undefined } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["png"], { type: "image/png" })));
    const api = createMockApi();
    const upload = vi.spyOn(api, "uploadCommentPicture");
    const target = (timeMs: number) => ({ kind: "video" as const, key: "demo/d.mp4", pathKind: "repo" as const, timeMs });
    const thread = await api.createCommentThread("wt-1", "worktree", { id: "from-chat", target: target(42_500), text: "Too fast" });
    // What a reload leaves of an unfinished comment: text and target, no still.
    useUnfinishedStore.setState({ items: [{ id: "kept", scopeId: "wt-1", key: "demo/d.mp4", target: target(7_000), text: "Half" }] });

    jumpToComment(thread);
    expect(useWorkspaceStore.getState().activeFilePath).toBe("demo/d.mp4");
    const bar = document.body.appendChild(document.createElement("div"));
    const { container } = render(
      <CommentableVideo variant="tab" takesFocus barSlot={bar} api={api} scope="worktree" scopeId="wt-1" location={videoLocation("demo/d.mp4")} />,
    );
    render(<CommentsPanel api={api} scopeId="wt-1" scopeKind="worktree" />);
    const video = container.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    expect(await screen.findByText("Too fast")).toBeTruthy();
    expect(video.currentTime).toBe(42.5);

    fireEvent.click(screen.getByRole("button", { name: /comment list/ }));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /Unfinished comment/ })));
    expect(video.currentTime).toBe(7);
    // A failed upload keeps the still, and adding again sends it.
    upload.mockRejectedValueOnce(new Error("offline"));
    const add = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "Add comment" })));
    await add();
    expect(screen.getByText(/Couldn’t upload the picture/)).toBeTruthy();
    await add();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[1]![2]).toBeInstanceOf(Blob);
    bar.remove();
  });

  it("a picture that won't upload: a new pick drops the error, and the comment can be added without it", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: () => undefined } as never);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["png"], { type: "image/png" })));
    const api = createMockApi();
    const upload = vi.spyOn(api, "uploadCommentPicture").mockRejectedValue(new Error("offline"));
    const bar = document.body.appendChild(document.createElement("div"));
    const { container } = render(
      <CommentableVideo variant="tab" barSlot={bar} api={api} scope="worktree" scopeId="wt-1" location={videoLocation("demo/e.mp4")} />,
    );
    fireEvent.loadedMetadata(container.querySelector("video")!);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const pick = async () => {
      const frame = container.querySelector(".cm-layer__catch")!;
      fireEvent.pointerDown(frame, { button: 0, clientX: 400, clientY: 225 });
      await act(async () => void fireEvent.pointerUp(frame, { button: 0, clientX: 400, clientY: 225 }));
    };
    const click = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name })));
    await pick();
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Glitch" } });
    await click("Add comment");
    expect(screen.getByText(/Couldn’t upload the picture/)).toBeTruthy();

    // The next pick has no still: that is what the box says, not the old upload error.
    toBlob.mockImplementation((done) => done(null));
    await pick();
    expect(screen.getByText(/No picture/)).toBeTruthy();
    expect(screen.queryByText(/Couldn’t upload/)).toBeNull();

    toBlob.mockImplementation((done) => done(new Blob(["png"], { type: "image/png" })));
    await pick();
    await click("Add comment");
    await click("Add without picture");
    expect(upload).toHaveBeenCalledTimes(2);
    expect((await api.listCommentThreads("wt-1", "worktree", { key: "demo/e.mp4" })).threads).toHaveLength(1);
    expect(screen.queryByRole("textbox")).toBeNull();
    bar.remove();
  });

  it("a replaced file reloads the player, and the open box gets a picture of the new video", async () => {
    let shot = "old";
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: () => undefined } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob([shot], { type: "image/png" })));
    const api = createMockApi();
    let changed = () => {};
    const on = api.on.bind(api);
    vi.spyOn(api, "on").mockImplementation((type, handler) => {
      if (type === "file:changed") changed = () => handler({ type: "file:changed", worktreeId: "wt-1", path: "demo/f.mp4" });
      return on(type, handler);
    });
    const upload = vi.spyOn(api, "uploadCommentPicture").mockRejectedValue(new Error("offline"));
    let modifiedMs = 1;
    const stat = await api.statPath("wt-1", "demo/f.mp4");
    vi.spyOn(api, "statPath").mockImplementation(async () => ({ ...stat, modifiedMs }));
    const bar = document.body.appendChild(document.createElement("div"));
    const { container } = render(
      <CommentableVideo variant="tab" barSlot={bar} api={api} scope="worktree" scopeId="wt-1" location={videoLocation("demo/f.mp4")} />,
    );
    const video = () => container.querySelector("video")!;
    fireEvent.loadedMetadata(video());
    act(() => void (video().currentTime = 8));
    fireEvent.timeUpdate(video());
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const frame = container.querySelector(".cm-layer__catch")!;
    fireEvent.pointerDown(frame, { button: 0, clientX: 400, clientY: 225 });
    await act(async () => void fireEvent.pointerUp(frame, { button: 0, clientX: 400, clientY: 225 }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Cut off" } });
    const before = video().getAttribute("src");

    const textbox = screen.getByRole("textbox");
    const signal = async () => {
      vi.useFakeTimers();
      await act(async () => changed());
      // A late watch event is bumped by a timer of its own, then the file has to hold still.
      await act(async () => void (await vi.advanceTimersByTimeAsync(SETTLE_MS)));
      await act(async () => void (await vi.advanceTimersByTimeAsync(3 * SETTLE_MS)));
      vi.useRealTimers();
    };

    // A signal alone (a touch, a reconnect) reloads nothing.
    await signal();
    expect(video().getAttribute("src")).toBe(before);

    shot = "newer";
    modifiedMs = 2;
    media.width = 0;
    await signal();
    expect(video().getAttribute("src")).not.toBe(before);
    expect(video().currentTime).toBe(8);
    // The box stays, with its focus, while the new file has no picture yet.
    expect(screen.getByRole("textbox")).toBe(textbox);
    media.width = 1600;
    await act(async () => void fireEvent.loadedData(video()));
    expect(screen.getByRole("textbox")).toHaveProperty("value", "Cut off");
    expect(screen.getByText(/The video changed/)).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Add comment" })));
    expect((upload.mock.calls[0]![2] as Blob).size).toBe("newer".length);

    // A shorter file: its frame can't be reached, and the box is still there to say so.
    media.length = 4;
    modifiedMs = 3;
    await signal();
    await act(async () => void fireEvent.loadedData(video()));
    expect(screen.getByRole("textbox")).toHaveProperty("value", "Cut off");
    expect(screen.getByText(/No picture/)).toBeTruthy();
    bar.remove();
  });
});
