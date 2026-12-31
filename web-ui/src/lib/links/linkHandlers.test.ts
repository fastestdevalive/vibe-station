import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./localDevUrl", () => ({ openLocalDevUrl: vi.fn() }));
vi.mock("./openExternal", () => ({ openExternal: vi.fn(), isTauri: () => false }));
vi.mock("./openFileLink", () => ({ openFileLink: vi.fn() }));
vi.mock("./openEntityLink", () => ({ openEntityLink: vi.fn() }));

import { dispatchLink } from "./linkHandlers";
import { subscribeLinkNotice } from "./linkNotice";
import { openLocalDevUrl } from "./localDevUrl";
import { openExternal } from "./openExternal";
import { openEntityLink } from "./openEntityLink";
import { openFileLink } from "./openFileLink";
import type { LinkContext } from "./types";

const ctx: LinkContext = { api: null, contextId: null, scope: "worktree" };

describe("dispatchLink", () => {
  beforeEach(() => vi.clearAllMocks());

  it("routes each kind to its opener, synchronously", () => {
    dispatchLink({ kind: "local-dev-url", url: "http://localhost:3000" }, ctx);
    expect(openLocalDevUrl).toHaveBeenCalledWith("http://localhost:3000", { external: false });
    dispatchLink({ kind: "external", url: "https://example.com" }, ctx);
    expect(openExternal).toHaveBeenCalledWith("https://example.com");
    dispatchLink({ kind: "system-scheme", url: "mailto:a@b.com" }, ctx);
    expect(openExternal).toHaveBeenCalledWith("mailto:a@b.com");
    dispatchLink({ kind: "file", path: "a.ts" }, ctx);
    expect(openFileLink).toHaveBeenCalledWith({ kind: "file", path: "a.ts" }, ctx);
    for (const t of [{ kind: "session", id: "vs-1-a-0123abcd" }, { kind: "worktree", id: "vs-1" }, { kind: "commit", sha: "abc1234" }] as const) {
      dispatchLink(t, ctx);
      expect(openEntityLink).toHaveBeenCalledWith(t, ctx);
    }
  });

  it("blocked is a no-op", () => {
    expect(() => dispatchLink({ kind: "blocked", reason: "test" }, ctx)).not.toThrow();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("a throwing or rejecting opener becomes a notice, never an exception", async () => {
    const notices: string[] = [];
    const unsub = subscribeLinkNotice((msg) => notices.push(msg));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.mocked(openExternal).mockImplementationOnce(() => {
      throw new Error("sync crash");
    });
    expect(() => dispatchLink({ kind: "external", url: "https://example.com" }, ctx)).not.toThrow();
    expect(notices).toEqual(["Could not open link"]);

    vi.mocked(openFileLink).mockRejectedValueOnce(new Error("async crash"));
    dispatchLink({ kind: "file", path: "a.ts" }, ctx);
    await vi.waitFor(() => expect(notices).toHaveLength(2));
    unsub();
  });
});
