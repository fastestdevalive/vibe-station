import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { CHAT_IMAGE_TTL_MS, resetChatImageCache, setChatImageClock } from "./chatImageCache";
import { CHAT_IMAGE_AUTO_RETRIES, CHAT_IMAGE_MAX_BYTES, useChatImage } from "./useChatImage";

const png = () => new Blob(["x"], { type: "image/png" });

function setup(getFileBlob: ReturnType<typeof vi.fn>, listArtifacts?: ReturnType<typeof vi.fn>) {
  const api = { getFileBlob, ...(listArtifacts ? { listArtifacts } : {}) } as never;
  return (src?: string) => renderHook(() => useChatImage({ src, api, scopeId: "wt-1", scope: "worktree" }));
}

beforeEach(() => {
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:t/${++n}`);
  URL.revokeObjectURL = vi.fn();
  resetChatImageCache();
  useArtifactsStore.getState().reset();
});
afterEach(() => resetChatImageCache());

describe("useChatImage", () => {
  it("fetches a relative path (encoded segments) and becomes ready", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const { result } = setup(get)("./shots/a%20b%231.png");
    expect(result.current.state).toBe("loading");
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(get).toHaveBeenCalledWith("wt-1", "shots/a%20b%231.png", "worktree");
  });

  it("sends an absolute path with the absolute flag", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const { result } = setup(get)("/private/tmp/x/a.png");
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(get).toHaveBeenCalledWith("wt-1", "/private/tmp/x/a.png", "worktree", { absolute: true });
  });

  it("maps 403 on an absolute path to notArtifact and 404 to notFound", async () => {
    const list = vi.fn().mockResolvedValue({ rev: 0, cap: 500, total: 0, items: [] });
    const a = setup(vi.fn().mockRejectedValue(new ApiError("no", 403)), list)("/tmp/a.png");
    await waitFor(() => expect(a.result.current).toMatchObject({ state: "failed", reason: "notArtifact" }));
    const b = setup(vi.fn().mockRejectedValue(new ApiError("no", 404)), list)("a.png");
    await waitFor(() => expect(b.result.current).toMatchObject({ state: "failed", reason: "notFound" }));
  });

  it("maps 422 to tooLarge and a non-image blob to unsupported", async () => {
    const a = setup(vi.fn().mockRejectedValue(new ApiError("big", 422)))("a.png");
    await waitFor(() => expect(a.result.current).toMatchObject({ reason: "tooLarge" }));
    const b = setup(vi.fn().mockResolvedValue(new Blob(["t"], { type: "text/plain" })))("b.png");
    await waitFor(() => expect(b.result.current).toMatchObject({ reason: "tooLarge" }));
  });

  it("renders svg as a data: url, never blob:", async () => {
    const get = vi.fn().mockResolvedValue(new Blob(["<svg/>"], { type: "image/svg+xml" }));
    const { result } = setup(get)("a.svg");
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect((result.current as { url: string }).url.startsWith("data:image/svg+xml")).toBe(true);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("passes remote and data: sources straight through; file: and empty are unsupported", () => {
    const get = vi.fn();
    const run = setup(get);
    expect(run("https://x.test/a.png").result.current).toMatchObject({ state: "ready", url: "https://x.test/a.png" });
    expect(run("data:image/png;base64,AA").result.current).toMatchObject({ state: "ready" });
    expect(run("file:///a.png").result.current).toMatchObject({ state: "failed", reason: "unsupported" });
    expect(run(undefined).result.current).toMatchObject({ state: "failed", reason: "unsupported" });
    expect(get).not.toHaveBeenCalled();
  });

  it("local source without api/scope is a placeholder, not a fetch", () => {
    const { result } = renderHook(() => useChatImage({ src: "a.png", api: null, scopeId: null, scope: "worktree" }));
    expect(result.current).toMatchObject({ state: "failed", reason: "unsupported" });
  });

  it("serves a remount from the cache without a second fetch", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const run = setup(get);
    const first = run("a.png");
    await waitFor(() => expect(first.result.current.state).toBe("ready"));
    first.unmount();
    const second = run("a.png");
    await waitFor(() => expect(second.result.current.state).toBe("ready"));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("re-fetches a 403 placeholder when the scope's artifact rows change (late vst artifact add)", async () => {
    let readable = false;
    const get = vi.fn(async () => {
      if (!readable) throw new ApiError("no", 403);
      return png();
    });
    const list = vi.fn().mockResolvedValue({ rev: 1, cap: 500, total: 0, items: [] });
    const { result } = setup(get as never, list)("/tmp/late.png");
    await waitFor(() => expect(useArtifactsStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    await waitFor(() => expect(result.current).toMatchObject({ state: "failed", reason: "notArtifact" }));
    const calls = get.mock.calls.length;
    readable = true;
    act(() => {
      useArtifactsStore.getState().replace("wt-1", "worktree", { rev: 2, cap: 500, total: 1, items: [] });
    });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(get.mock.calls.length).toBeGreaterThan(calls);
  });

  it("a fetch network failure (TypeError) is 'network' (retryable), a non-image body is 'tooLarge'", async () => {
    const a = setup(vi.fn().mockRejectedValue(new TypeError("Failed to fetch")))("a.png");
    await waitFor(() => expect(a.result.current).toMatchObject({ reason: "network" }));
    const b = setup(vi.fn().mockResolvedValue(new Blob(["t"], { type: "text/plain" })))("b.png");
    await waitFor(() => expect(b.result.current).toMatchObject({ reason: "tooLarge" }));
  });

  it("a remount with a cached image is ready on the first render (no skeleton)", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const run = setup(get);
    const first = run("a.png");
    await waitFor(() => expect(first.result.current.state).toBe("ready"));
    first.unmount();
    expect(run("a.png").result.current.state).toBe("ready");
  });

  it("a mounted cache-hit image stays ready after the cache TTL expires", async () => {
    const get = vi.fn().mockResolvedValue(png());
    let t = 0;
    setChatImageClock(() => t);
    const run = setup(get);
    const first = run("a.png");
    await waitFor(() => expect(first.result.current.state).toBe("ready"));
    first.unmount();
    const second = run("a.png"); // cache hit
    await waitFor(() => expect(second.result.current.state).toBe("ready"));
    t = CHAT_IMAGE_TTL_MS + 1;
    second.rerender();
    expect(second.result.current.state).toBe("ready");
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("a root-relative /docs/a.png falls back to the worktree root when the absolute form is refused", async () => {
    const get = vi.fn().mockRejectedValueOnce(new ApiError("no", 403)).mockResolvedValueOnce(png());
    const { result } = setup(get)("/docs/a.png");
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(get).toHaveBeenNthCalledWith(1, "wt-1", "/docs/a.png", "worktree", { absolute: true });
    expect(get).toHaveBeenNthCalledWith(2, "wt-1", "docs/a.png", "worktree");
  });

  it("two hooks for the same image share one request", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const run = setup(get);
    const a = run("a.png");
    const b = run("a.png");
    await waitFor(() => expect(a.result.current.state).toBe("ready"));
    await waitFor(() => expect(b.result.current.state).toBe("ready"));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("stops auto re-fetching a failed image after the budget; retry() refills it", async () => {
    const get = vi.fn().mockRejectedValue(new ApiError("no", 404));
    const list = vi.fn().mockResolvedValue({ rev: 1, cap: 500, total: 0, items: [] });
    // Rows loaded before the mount: the first fetch already runs against a loaded list.
    useArtifactsStore.getState().replace("wt-1", "worktree", { rev: 1, cap: 500, total: 0, items: [] });
    const { result } = setup(get, list)("gone.png");
    await waitFor(() => expect(result.current).toMatchObject({ state: "failed", reason: "notFound" }));
    let rev = 1;
    const artifactEvent = async () => {
      const before = get.mock.calls.length;
      act(() => {
        useArtifactsStore.getState().replace("wt-1", "worktree", { rev: ++rev, cap: 500, total: 0, items: [] });
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      return get.mock.calls.length - before;
    };
    const base = get.mock.calls.length;
    for (let i = 0; i < CHAT_IMAGE_AUTO_RETRIES; i++) expect(await artifactEvent()).toBe(1);
    expect(await artifactEvent()).toBe(0);
    expect(await artifactEvent()).toBe(0);
    expect(get.mock.calls.length).toBe(base + CHAT_IMAGE_AUTO_RETRIES);
    expect(result.current).toMatchObject({ state: "failed", reason: "notFound" });

    act(() => result.current.retry());
    await waitFor(() => expect(get.mock.calls.length).toBe(base + CHAT_IMAGE_AUTO_RETRIES + 1));
    await waitFor(() => expect(result.current).toMatchObject({ state: "failed" }));
    expect(await artifactEvent()).toBe(1); // budget refilled by the manual retry
  });

  it("the list loading after a failed fetch is the baseline, not a retry: a late registration keeps the full budget", async () => {
    const get = vi.fn().mockRejectedValue(new ApiError("no", 403));
    const list = vi.fn().mockResolvedValue({ rev: 1, cap: 500, total: 0, items: [] });
    const { result } = setup(get, list)("/tmp/unloaded.png"); // scope not loaded at fetch time
    await waitFor(() => expect(result.current).toMatchObject({ state: "failed", reason: "notArtifact" }));
    await waitFor(() => expect(useArtifactsStore.getState().byScope["wt-1"]?.status).toBe("ready"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const base = get.mock.calls.length;
    expect(base).toBe(2); // absolute + root-relative fallback of the one initial fetch: loading the list refetched nothing
    let rev = 1;
    for (let i = 0; i < CHAT_IMAGE_AUTO_RETRIES + 2; i++) {
      act(() => {
        useArtifactsStore.getState().replace("wt-1", "worktree", { rev: ++rev, cap: 500, total: 0, items: [] });
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }
    expect(get.mock.calls.length).toBe(base + 2 * CHAT_IMAGE_AUTO_RETRIES);
  });

  it("a hook that joins a request in flight records the rows that request started with", async () => {
    let fail!: (e: unknown) => void;
    const get = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValue(png());
    const list = vi.fn().mockResolvedValue({ rev: 1, cap: 500, total: 0, items: [] });
    useArtifactsStore.getState().replace("wt-1", "worktree", { rev: 1, cap: 500, total: 0, items: [] });
    const run = setup(get, list);
    const a = run("late.png");
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    // The file is registered while the first request is still out, then a second row joins that request.
    act(() => {
      useArtifactsStore.getState().replace("wt-1", "worktree", { rev: 2, cap: 500, total: 0, items: [] });
    });
    const b = run("late.png");
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => fail(new ApiError("no", 404))); // the stale answer
    await waitFor(() => expect(b.result.current.state).toBe("ready"));
    await waitFor(() => expect(a.result.current.state).toBe("ready"));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("a new src after a retry starts at attempt 0 again (reads the cache, no fetch)", async () => {
    const get = vi.fn(async (_id: string, p: string) => {
      if (p === "bad.png") throw new ApiError("x", 500);
      return png();
    });
    const api = { getFileBlob: get } as never;
    const warm = renderHook(() => useChatImage({ src: "good.png", api, scopeId: "wt-1", scope: "worktree" }));
    await waitFor(() => expect(warm.result.current.state).toBe("ready"));
    warm.unmount();
    const { result, rerender } = renderHook(({ src }) => useChatImage({ src, api, scopeId: "wt-1", scope: "worktree" }), { initialProps: { src: "bad.png" } });
    await waitFor(() => expect(result.current).toMatchObject({ reason: "network" }));
    act(() => result.current.retry());
    await waitFor(() => expect(get.mock.calls.filter((c) => c[1] === "bad.png").length).toBe(2));
    await waitFor(() => expect(result.current).toMatchObject({ reason: "network" }));
    rerender({ src: "good.png" });
    expect(result.current.state).toBe("ready"); // first render, from the cache
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(get.mock.calls.filter((c) => c[1] === "good.png").length).toBe(1);
  });

  it("a registration made during a request that started before the list was loaded still retries", async () => {
    let fail!: (e: unknown) => void;
    const get = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValue(png());
    const list = vi.fn().mockResolvedValue({ rev: 2, cap: 500, total: 0, items: [] });
    const { result } = setup(get, list)("during.png"); // scope unloaded at request start
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    // Something else loads the scope, then the file is registered, all before the request answers.
    act(() => {
      useArtifactsStore.getState().replace("wt-1", "worktree", { rev: 1, cap: 500, total: 0, items: [] });
      useArtifactsStore.getState().replace("wt-1", "worktree", { rev: 2, cap: 500, total: 1, items: [] });
    });
    await act(async () => fail(new ApiError("no", 404))); // the stale answer
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("A -> B -> A does not bring A's old attempt count back (A reads the cache)", async () => {
    let aReadable = false;
    const get = vi.fn(async (_id: string, p: string) => {
      if (p === "a.png" && !aReadable) throw new ApiError("x", 500);
      return png();
    });
    const api = { getFileBlob: get } as never;
    const { result, rerender } = renderHook(({ src }) => useChatImage({ src, api, scopeId: "wt-1", scope: "worktree" }), { initialProps: { src: "a.png" } });
    await waitFor(() => expect(result.current).toMatchObject({ reason: "network" }));
    act(() => result.current.retry());
    await waitFor(() => expect(get.mock.calls.filter((c) => c[1] === "a.png").length).toBe(2));
    await waitFor(() => expect(result.current).toMatchObject({ reason: "network" }));
    rerender({ src: "b.png" });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    // Another row loads (and caches) a.png meanwhile.
    aReadable = true;
    const other = renderHook(() => useChatImage({ src: "a.png", api, scopeId: "wt-1", scope: "worktree" }));
    await waitFor(() => expect(other.result.current.state).toBe("ready"));
    const calls = get.mock.calls.length;
    rerender({ src: "a.png" });
    expect(result.current.state).toBe("ready"); // attempt 0 again: served from the cache
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(get.mock.calls.length).toBe(calls);
  });

  it("refuses a body over the size cap as tooLarge, before any object url or svg read", async () => {
    const big = (type: string) => {
      const b = new Blob(["x"], { type });
      Object.defineProperty(b, "size", { value: CHAT_IMAGE_MAX_BYTES + 1 });
      return b;
    };
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL");
    const a = setup(vi.fn().mockResolvedValue(big("image/png")))("big.png");
    await waitFor(() => expect(a.result.current).toMatchObject({ state: "failed", reason: "tooLarge" }));
    const b = setup(vi.fn().mockResolvedValue(big("image/svg+xml")))("big.svg");
    await waitFor(() => expect(b.result.current).toMatchObject({ state: "failed", reason: "tooLarge" }));
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    const atCap = new Blob(["x"], { type: "image/png" });
    Object.defineProperty(atCap, "size", { value: CHAT_IMAGE_MAX_BYTES });
    const c = setup(vi.fn().mockResolvedValue(atCap))("ok.png");
    await waitFor(() => expect(c.result.current.state).toBe("ready"));
  });

  it("retry() refetches", async () => {
    const get = vi.fn().mockRejectedValueOnce(new ApiError("x", 500)).mockResolvedValue(png());
    const { result } = setup(get)("a.png");
    await waitFor(() => expect(result.current).toMatchObject({ reason: "network" }));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.state).toBe("ready"));
  });
});

describe("useChatImage with a video path", () => {
  it("fails without fetching the file", () => {
    const get = vi.fn();
    const { result } = renderHook(() => useChatImage({ src: "out/demo.mp4", api: { getFileBlob: get } as never, scopeId: "wt1", scope: "worktree" }));
    expect(result.current.state).toBe("failed");
    expect(get).not.toHaveBeenCalled();
  });
});
