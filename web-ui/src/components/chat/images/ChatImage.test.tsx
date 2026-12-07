import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { StreamingMarkdown } from "../StreamingMarkdown";
import { putCachedChatImage, resetChatImageCache } from "./chatImageCache";

const png = () => new Blob(["x"], { type: "image/png" });
const apiWith = (getFileBlob: ReturnType<typeof vi.fn>) =>
  ({ getFileBlob, listArtifacts: vi.fn().mockResolvedValue({ rev: 1, cap: 500, total: 0, items: [] }) }) as never;

function md(source: string, getFileBlob: ReturnType<typeof vi.fn>) {
  return render(<StreamingMarkdown source={source} api={apiWith(getFileBlob)} worktreeId="wt-1" scope="worktree" chatImages />);
}

beforeEach(() => {
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:t/${++n}`);
  URL.revokeObjectURL = vi.fn();
  resetChatImageCache();
  useArtifactsStore.getState().reset();
});

describe("ChatImage in assistant markdown", () => {
  it("renders an absolute artifact image and opens the zoom overlay with Enter/click", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const { container } = md("![shot](/private/tmp/x/a.png)", get);
    await waitFor(() => expect(container.querySelector("img.markdown-img")).toBeTruthy());
    expect(get).toHaveBeenCalledWith("wt-1", "/private/tmp/x/a.png", "worktree", { absolute: true });
    const btn = screen.getByRole("button", { name: "Open image: shot" });
    fireEvent.click(btn);
    expect(screen.getByRole("button", { name: /close fullscreen/i })).toBeTruthy();
  });

  it("shows the vst artifact add hint for an unregistered absolute path", async () => {
    const { container } = md("![b](/tmp/nope.png)", vi.fn().mockRejectedValue(new ApiError("no", 403)));
    await waitFor(() => expect(container.textContent).toContain("vst artifact add"));
    expect(container.querySelector("img")).toBeNull();
  });

  it.each([
    [new ApiError("x", 404), "Image not found"],
    [new ApiError("x", 422), "Image too large or unsupported"],
  ])("placeholder text for %s", async (err, text) => {
    const { container } = md("![c](c.png)", vi.fn().mockRejectedValue(err));
    await waitFor(() => expect(container.textContent).toContain(text));
  });

  it("renders data:image sources and flags file: as unsupported", async () => {
    const { container } = md("![d](data:image/png;base64,iVBORw0KGgo=) ![f](file:///tmp/a.png)", vi.fn());
    await waitFor(() => expect(container.querySelector('img[src^="data:image/png"]')).toBeTruthy());
    expect(container.textContent).toContain("Unsupported image address");
  });

  it("an image inside a paragraph and a table cell has no invalid DOM nesting", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = md("Text ![a](a.png) end\n\n| x |\n|---|\n| ![b](b.png) |\n", vi.fn().mockResolvedValue(png()));
    await waitFor(() => expect(container.querySelectorAll("img.markdown-img").length).toBe(2));
    expect(err.mock.calls.flat().join(" ")).not.toMatch(/validateDOMNesting|cannot be a descendant/);
    err.mockRestore();
  });

  it("a remount reuses the cache (one fetch) and keeps the surrounding text findable", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const first = md("hello ![a](a.png)", get);
    await waitFor(() => expect(first.container.querySelector("img")).toBeTruthy());
    first.unmount();
    const second = md("hello ![a](a.png)", get);
    await waitFor(() => expect(second.container.querySelector("img")).toBeTruthy());
    expect(get).toHaveBeenCalledTimes(1);
    expect(second.container.textContent).toContain("hello");
  });

  it("without chatImages (thinking, task output) the legacy MarkdownImage is used", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const { container } = render(
      <StreamingMarkdown source="![a](/private/tmp/a.png)" api={apiWith(get)} worktreeId="wt-1" scope="worktree" />,
    );
    // Legacy path: leading slash stripped, no `absolute` option, and no ChatImage markup.
    await waitFor(() => expect(get).toHaveBeenCalledWith("wt-1", "private/tmp/a.png", "worktree"));
    expect(container.querySelector(".chat-image")).toBeNull();
  });

  it("an image inside a link renders no nested button (the link owns the click)", async () => {
    const { container } = md("[![shot](a.png)](https://example.test/x)", vi.fn().mockResolvedValue(png()));
    await waitFor(() => expect(container.querySelector("a img.markdown-img")).toBeTruthy());
    expect(container.querySelector("a button")).toBeNull();
  });

  it("a failed image inside a link has no Retry button", async () => {
    const { container } = md("[![shot](gone.png)](https://example.test/x)", vi.fn().mockRejectedValue(new ApiError("no", 404)));
    await waitFor(() => expect(container.textContent).toContain("Image not found"));
    expect(container.querySelector("a button")).toBeNull();
  });

  it("a broken <img> shows 'Couldn't load image' and Retry refetches", async () => {
    const get = vi.fn().mockResolvedValue(png());
    const { container } = md("![a](a.png)", get);
    await waitFor(() => expect(container.querySelector("img.markdown-img")).toBeTruthy());
    fireEvent.error(container.querySelector("img.markdown-img") as Element);
    await waitFor(() => expect(container.textContent).toContain("Couldn't load image"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(container.querySelector("img.markdown-img")).toBeTruthy());
  });

  it("keeps the object url on screen alive when its key is stored again and the cache overflows", async () => {
    const { container } = md("![a](a.png)", vi.fn().mockResolvedValue(png()));
    await waitFor(() => expect(container.querySelector("img.markdown-img")).toBeTruthy());
    const shown = (container.querySelector("img.markdown-img") as HTMLImageElement).getAttribute("src") as string;
    vi.mocked(URL.revokeObjectURL).mockClear(); // drop the revokes of the previous test's entries (cache reset)
    putCachedChatImage("worktree:wt-1:r:a.png", png()); // a refresh of the same image elsewhere
    for (let i = 0; i < 60; i++) putCachedChatImage(`other-${i}`, png());
    expect(URL.revokeObjectURL).toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(shown);
  });

  it("the placeholder is a group so its Retry button stays reachable", async () => {
    const { container } = md("![a](gone.png)", vi.fn().mockRejectedValue(new ApiError("no", 404)));
    await waitFor(() => expect(container.querySelector('[role="group"] button')).toBeTruthy());
  });
});
