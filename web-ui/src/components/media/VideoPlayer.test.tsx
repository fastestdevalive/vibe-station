import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";
import type { CommentSurface } from "@/components/comments/surface";
import { VideoPlayer } from "./VideoPlayer";
import { SETTLE_MS } from "./useVideoFileChanged";
import { VIDEO_NOT_ARTIFACT_TEXT } from "./VideoCards";
import { formatClock } from "./videoFormat";

const mint = vi.fn();
const api = { createMediaTicket: mint } as never;
const ticket = (n = 1) => ({ url: `http://d/api/media/t${n}`, expiresAt: "" });
const desktop = () => ((window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t");
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const videoIn = (c: HTMLElement) => c.querySelector("video") as HTMLVideoElement;

function setup(props: Partial<React.ComponentProps<typeof VideoPlayer>> = {}) {
  const view = render(<VideoPlayer api={api} scopeId="wt1" scope="worktree" path="out/demo clip.mp4" {...props} />);
  const video = view.container.querySelector("video") as HTMLVideoElement;
  return { ...view, video };
}

beforeEach(() => {
  mint.mockReset().mockResolvedValue(ticket());
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { value: false, configurable: true });
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { value: true, configurable: true });
    this.dispatchEvent(new Event("pause"));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__VST_TOKEN__;
});

describe("VideoPlayer", () => {
  it("streams from the file route, never autoplays, metadata only, muted", () => {
    const { video } = setup();
    expect(video.getAttribute("src")).toMatch(/\/worktrees\/wt1\/files\/out\/demo%20clip\.mp4\?v=\d+$/);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.autoplay).toBe(false);
    expect(video.muted).toBe(true);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it("renders one card: poster screen, control row, caption row with a download link", () => {
    const { container, video } = setup();
    expect(container.querySelector(".video-player__screen video")).toBe(video);
    expect(container.querySelector(".video-player__controls")).toBeTruthy();
    expect(container.querySelector(".video-player__caption")?.textContent).toContain("demo clip.mp4");
    expect(screen.getByRole("slider", { name: "Seek" })).toBeTruthy();
    // Nothing here leaves the app: no browser-tab link, only a download.
    const download = screen.getByRole("link", { name: "Download" });
    expect(download.getAttribute("download")).toBe("demo clip.mp4");
    expect(download.getAttribute("target")).toBeNull();
    expect(container.querySelector(".video-player--playing")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(container.querySelector(".video-player--playing")).toBeTruthy();
  });

  it("ignores an answer about a file that has been replaced since", async () => {
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    let changed = () => {};
    let modifiedMs = 1;
    const watching = {
      send: async () => {},
      on: (type: string, handler: (ev: unknown) => void) => {
        if (type === "file:changed") changed = () => handler({ type, worktreeId: "wt1", path: "a.mp4" });
        return () => {};
      },
      statPath: async () => ({ size: 1, modifiedMs }),
    } as never;
    vi.useFakeTimers();
    const { container, video } = setup({ api: watching, path: "a.mp4" });
    await act(async () => {});
    fireEvent.error(video);
    modifiedMs = 2;
    await act(async () => changed());
    await act(async () => void (await vi.advanceTimersByTimeAsync(3 * SETTLE_MS)));
    expect(videoIn(container)).not.toBe(video);
    await act(async () => answer({ status: 500, ok: false, headers: new Headers() } as Response));
    expect(container.querySelector(".video-player--failed")).toBeNull();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reloads a failed player once its missing file appears, without calling it a change", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 404, ok: false, headers: new Headers() }) as Response));
    let changed = () => {};
    let there = false;
    const watching = {
      send: async () => {},
      on: (type: string, handler: (ev: unknown) => void) => {
        if (type === "file:changed") changed = () => handler({ type, worktreeId: "wt1", path: "a.mp4" });
        return () => {};
      },
      statPath: async () => {
        if (!there) throw new ApiError("missing", 404);
        return { size: 1, modifiedMs: 1 };
      },
    } as never;
    const onFileChanged = vi.fn();
    vi.useFakeTimers();
    const { container, video } = setup({ api: watching, path: "a.mp4", onFileChanged });
    await act(async () => void fireEvent.error(video));
    expect(container.querySelector(".video-player--failed")).toBeTruthy();
    there = true;
    await act(async () => changed());
    await act(async () => void (await vi.advanceTimersByTimeAsync(3 * SETTLE_MS)));
    expect(container.querySelector(".video-player--failed")).toBeNull();
    expect(onFileChanged).not.toHaveBeenCalled();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends an absolute path as one encoded segment", () => {
    const { video } = setup({ path: "/tmp/a.mp4", absolute: true });
    expect(video.getAttribute("src")).toMatch(/\/files\/%2Ftmp%2Fa\.mp4\?v=\d+$/);
  });

  it("toggles play/pause with the button and with Space", () => {
    const { video } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    fireEvent.keyDown(video.closest(".video-player") as HTMLElement, { key: " " });
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
  });

  it("pauses the previously playing video when another starts", () => {
    const a = setup();
    const b = setup({ path: "b.mp4" });
    fireEvent.click(a.container.querySelector("button[aria-label='Play']") as HTMLElement);
    fireEvent.click(b.container.querySelector("button[aria-label='Play']") as HTMLElement);
    expect(a.container.querySelector("button[aria-label='Play']")).toBeTruthy();
    expect(b.container.querySelector("button[aria-label='Pause']")).toBeTruthy();
  });

  it("changes speed from the menu and toggles mute", () => {
    const { video } = setup();
    fireEvent.change(screen.getByRole("combobox", { name: "Playback speed" }), { target: { value: "1.5" } });
    expect(video.playbackRate).toBe(1.5);
    fireEvent.click(screen.getByRole("button", { name: "Unmute" }));
    expect(video.muted).toBe(false);
  });

  it("shows the fallback card with filename and the way into the preview on error", async () => {
    const onOpenFile = vi.fn();
    const { video } = setup({ onOpenFile });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 413 }));
    await act(async () => {
      fireEvent.error(video);
    });
    expect(screen.getByText("demo clip.mp4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in new tab" }));
    expect(onOpenFile).toHaveBeenCalled();
  });

  it("desktop: mints on play, not on mount; CORS source; the ticket is never a link", async () => {
    desktop();
    const onOpenFile = vi.fn();
    const { container, video } = setup({ onOpenFile });
    expect(mint).not.toHaveBeenCalled();
    expect(video.getAttribute("src")).toBeNull();
    press("Play");
    await act(async () => {});
    expect(mint).toHaveBeenCalledWith("wt1", "out/demo clip.mp4", "worktree", { absolute: false });
    expect(videoIn(container).getAttribute("src")).toBe("http://d/api/media/t1");
    expect(videoIn(container).getAttribute("crossorigin")).toBe("anonymous");
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(container.querySelector("a")).toBeNull();
  });

  it("desktop: an error re-mints once and resumes where it was; a second error shows the card", async () => {
    desktop();
    mint.mockResolvedValueOnce(ticket(1)).mockResolvedValueOnce(ticket(2));
    const { container } = setup();
    press("Play");
    await act(async () => {});
    const first = videoIn(container);
    first.currentTime = 7;
    fireEvent.timeUpdate(first);
    press("Unmute");
    fireEvent.volumeChange(first);
    await act(async () => void fireEvent.error(first));
    const second = videoIn(container);
    expect(second.getAttribute("src")).toBe("http://d/api/media/t2");
    expect(second.currentTime).toBe(7);
    expect(second.muted).toBe(false);
    await act(async () => void fireEvent.error(second));
    expect(mint).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("group", { name: /can't be played/ })).toBeTruthy();
  });

  it("desktop: playing past the failure gives the re-mint back", async () => {
    desktop();
    const { container } = setup();
    press("Play");
    await act(async () => {});
    await act(async () => void fireEvent.error(videoIn(container)));
    const video = videoIn(container);
    Object.defineProperty(video, "paused", { value: false, configurable: true });
    video.currentTime = 1;
    fireEvent.timeUpdate(video);
    await act(async () => void fireEvent.error(video));
    expect(mint).toHaveBeenCalledTimes(3);
  });

  it("desktop: resuming a comment on an unloaded video stays at its time", async () => {
    desktop();
    vi.useFakeTimers();
    let surface: CommentSurface | undefined;
    const comments = { key: "a.mp4", pathKind: "repo" as const, threads: [], selectedId: null, onSelect: () => undefined, onSurface: (s: CommentSurface) => (surface = s) };
    const { container } = setup({ comments });
    // What the kit's `resume` does: reveal, then freeze.
    act(() => surface!.reveal({ target: { kind: "video", key: "a.mp4", timeMs: 12_400 } }));
    await act(async () => {
      void surface!.freeze!();
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(videoIn(container).currentTime).toBe(12.4);
    vi.useRealTimers();
  });

  it("keeps the agent's link text as the caption", () => {
    setup({ label: "my demo" });
    expect(screen.getByText("my demo")).toBeTruthy();
  });

  it("after Retry the scroll-away observer pauses the live <video>, not a detached one", async () => {
    let cb: IntersectionObserverCallback = () => undefined;
    class IO {
      constructor(c: IntersectionObserverCallback) { cb = c; }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", IO);
    desktop();
    mint.mockRejectedValueOnce(new ApiError("denied", 403));
    const { container } = setup({ path: "/tmp/x/a.mp4", absolute: true });
    press("Play");
    await act(async () => {});
    press("Retry");
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    act(() => cb([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver));
    expect(container.querySelector(".video-player--playing")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("a path change re-mounts clean state (no stale failure)", async () => {
    desktop();
    mint.mockRejectedValue(new Error("boom"));
    const { rerender } = setup();
    press("Play");
    await act(async () => {});
    expect(screen.getByRole("group", { name: /can't be played/ })).toBeTruthy();
    rerender(<VideoPlayer api={api} scopeId="wt1" scope="worktree" path="other.mp4" />);
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it("arrows seek 5 s, Shift+arrows 0.1 s", () => {
    const { video } = setup();
    const player = video.closest(".video-player") as HTMLElement;
    fireEvent.keyDown(player, { key: "ArrowRight" });
    expect(video.currentTime).toBe(5);
    fireEvent.keyDown(player, { key: "ArrowLeft", shiftKey: true });
    expect(video.currentTime).toBeCloseTo(4.9);
  });
});

describe("VideoPlayer outside the root (same rule as chat images)", () => {
  const out = { path: "/tmp/elsewhere/a.mp4", absolute: true };

  it("desktop: a 403 on an absolute path is the notArtifact placeholder; Retry plays once registered", async () => {
    desktop();
    mint.mockRejectedValueOnce(new ApiError("denied", 403));
    const { container } = setup(out);
    press("Play");
    await act(async () => {});
    expect(VIDEO_NOT_ARTIFACT_TEXT).toBe("Not shown — run `vst artifact add <path>`");
    expect(screen.getByText(VIDEO_NOT_ARTIFACT_TEXT)).toBeTruthy();
    expect(container.querySelector("video")).toBeNull();
    press("Retry");
    await act(async () => {});
    expect(videoIn(container).getAttribute("src")).toBe("http://d/api/media/t1");
  });

  it("direct mode: a 403 on the HEAD probe of an absolute path is the notArtifact placeholder", async () => {
    const { video } = setup(out);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 403 }));
    await act(async () => {
      fireEvent.error(video);
    });
    expect(screen.getByText(VIDEO_NOT_ARTIFACT_TEXT)).toBeTruthy();
  });

  it("a 403 for an in-root (relative) path is the generic fallback, not the artifact hint", async () => {
    desktop();
    mint.mockRejectedValue(new ApiError("denied", 403));
    setup();
    press("Play");
    await act(async () => {});
    expect(screen.queryByText(VIDEO_NOT_ARTIFACT_TEXT)).toBeNull();
    expect(screen.getByRole("group", { name: /can't be played/ })).toBeTruthy();
  });
});

describe("formatClock", () => {
  it("formats m:ss and h:mm:ss", () => {
    expect(formatClock(65)).toBe("1:05");
    expect(formatClock(3725)).toBe("1:02:05");
    expect(formatClock(NaN)).toBe("0:00");
  });
});
