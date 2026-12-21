import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";
import { VIDEO_NOT_ARTIFACT_TEXT, VideoPlayer, clearVideoBlobCache, formatClock } from "./VideoPlayer";

const api = { getFileBlob: vi.fn() } as never;

function setup(props: Partial<React.ComponentProps<typeof VideoPlayer>> = {}) {
  const view = render(<VideoPlayer api={api} scopeId="wt1" scope="worktree" path="out/demo clip.mp4" {...props} />);
  const video = view.container.querySelector("video") as HTMLVideoElement;
  return { ...view, video };
}

beforeEach(() => {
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
  clearVideoBlobCache();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__VST_TOKEN__;
});

describe("VideoPlayer", () => {
  it("streams from the file route, never autoplays, metadata only, muted", () => {
    const { video } = setup();
    expect(video.getAttribute("src")).toMatch(/\/worktrees\/wt1\/files\/out\/demo%20clip\.mp4$/);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.autoplay).toBe(false);
    expect(video.muted).toBe(true);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it("renders one card: poster screen, control row, caption row with an open-in-tab link", () => {
    const { container, video } = setup();
    expect(container.querySelector(".video-player__screen video")).toBe(video);
    expect(container.querySelector(".video-player__controls")).toBeTruthy();
    expect(container.querySelector(".video-player__caption")?.textContent).toContain("demo clip.mp4");
    const open = screen.getByRole("link", { name: "Open in new tab" });
    expect(open.getAttribute("target")).toBe("_blank");
    expect(container.querySelector(".video-player--playing")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(container.querySelector(".video-player--playing")).toBeTruthy();
  });

  it("sends an absolute path as one encoded segment", () => {
    const { video } = setup({ path: "/tmp/a.mp4", absolute: true });
    expect(video.getAttribute("src")).toMatch(/\/files\/%2Ftmp%2Fa\.mp4$/);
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

  it("shows the fallback card with filename and Open file on error", async () => {
    const onOpenFile = vi.fn();
    const { video } = setup({ onOpenFile });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 413 }));
    await act(async () => {
      fireEvent.error(video);
    });
    expect(screen.getByText("demo clip.mp4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open file" }));
    expect(onOpenFile).toHaveBeenCalled();
  });

  it("uses getFileBlob (object URL, revoked on unmount) when a Tauri token is set", async () => {
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob.mockResolvedValue(new Blob(["x"]));
    URL.createObjectURL = vi.fn(() => "blob:v");
    URL.revokeObjectURL = vi.fn();
    const get = (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob;
    get.mockClear();
    const { video, unmount } = setup();
    await act(async () => {});
    // Nothing is fetched on mount; the open link never points at a revocable blob URL.
    expect(get).not.toHaveBeenCalled();
    expect(video.getAttribute("src")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open in new tab" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(1);
    expect(video.getAttribute("src")).toBe("blob:v");
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:v");
  });

  it("two concurrent players share one fetch and one URL; revoked only on the last release", async () => {
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    const get = (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob;
    get.mockReset().mockResolvedValue(new Blob(["x"]));
    URL.createObjectURL = vi.fn(() => "blob:shared");
    URL.revokeObjectURL = vi.fn();
    const a = setup();
    const b = setup();
    fireEvent.click(a.container.querySelector("button[aria-label='Play']") as HTMLElement);
    fireEvent.click(b.container.querySelector("button[aria-label='Play']") as HTMLElement);
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    a.unmount();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    b.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:shared");
  });

  it("shows the fallback card when the blob read is refused (too large)", async () => {
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob.mockRejectedValue(new Error("413"));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await act(async () => {});
    expect(screen.getByRole("group", { name: /can't be played/ })).toBeTruthy();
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
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    const get = (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob;
    get.mockReset().mockRejectedValueOnce(new ApiError("denied", 403)).mockResolvedValue(new Blob(["x"]));
    URL.createObjectURL = vi.fn(() => "blob:r");
    URL.revokeObjectURL = vi.fn();
    const { container } = setup({ path: "/tmp/x/a.mp4", absolute: true });
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    act(() => cb([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver));
    expect(container.querySelector(".video-player--playing")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("a path change re-mounts clean state (no stale failure)", async () => {
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    const get = (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob;
    get.mockReset().mockRejectedValue(new Error("413"));
    const { rerender } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await act(async () => {});
    expect(screen.getByRole("group", { name: /can't be played/ })).toBeTruthy();
    rerender(<VideoPlayer api={api} scopeId="wt1" scope="worktree" path="other.mp4" />);
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("VideoPlayer outside the root (same rule as chat images)", () => {
  const out = { path: "/tmp/elsewhere/a.mp4", absolute: true };

  it("blob mode: a 403 on an absolute path is the notArtifact placeholder", async () => {
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob.mockRejectedValue(new ApiError("denied", 403));
    const { container } = setup(out);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await act(async () => {});
    expect(VIDEO_NOT_ARTIFACT_TEXT).toBe("Not shown — run `vst artifact add <path>`");
    expect(screen.getByText(VIDEO_NOT_ARTIFACT_TEXT)).toBeTruthy();
    expect(container.querySelector("video")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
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
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob.mockRejectedValue(new ApiError("denied", 403));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await act(async () => {});
    expect(screen.queryByText(VIDEO_NOT_ARTIFACT_TEXT)).toBeNull();
    expect(screen.getByRole("group", { name: /can't be played/ })).toBeTruthy();
  });

  it("Retry re-reads the file and plays once it is registered", async () => {
    (window as unknown as Record<string, unknown>).__VST_TOKEN__ = "t";
    const get = (api as unknown as { getFileBlob: ReturnType<typeof vi.fn> }).getFileBlob;
    get.mockReset().mockRejectedValueOnce(new ApiError("denied", 403)).mockResolvedValue(new Blob(["x"]));
    URL.createObjectURL = vi.fn(() => "blob:ok");
    URL.revokeObjectURL = vi.fn();
    const { container } = setup(out);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {});
    expect(container.querySelector("video")?.getAttribute("src")).toBe("blob:ok");
  });
});

describe("formatClock", () => {
  it("formats m:ss and h:mm:ss", () => {
    expect(formatClock(65)).toBe("1:05");
    expect(formatClock(3725)).toBe("1:02:05");
    expect(formatClock(NaN)).toBe("0:00");
  });
});
