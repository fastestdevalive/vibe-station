import { registerSurfaceKind } from "../data/surfaceKinds";
import { describe, expect, it } from "vitest";
import type { CommentTarget } from "@/api/types";
import { makeThread } from "../testThreads";
import { describeTarget } from "./describe";
import { anchorNote } from "./status";

describe("what a comment row says", () => {
  it("names a video's file except where the file is already named", () => {
    const video: CommentTarget = { kind: "video", key: "out/demo.mp4", pathKind: "repo", timeMs: 12_400 };
    expect(describeTarget(video).place).toBe("demo.mp4 · 0:12.4");
    expect(describeTarget(video, true).place).toBe("0:12.4");
  });

  it("shows hidden characters in the quote literally", () => {
    expect(describeTarget(makeThread({ target: { surface: "markdown", quote: "a\u202eb" } }).target).detail).toBe("a<U+202E>b");
  });

  it("says why it can't check", () => {
    const at = (reason?: string) => anchorNote(makeThread({ anchor: { state: "cant_check", reason } }), false);
    expect(at("file_too_large")).toMatch(/file is too large/);
    expect(at("watch_limit")).toMatch(/too many watched files/);
    expect(at()).toBe("Can’t check whether this changed.");
  });
});

it("names a target's key with its surface kind's registered name", () => {
  const target = { kind: "device", key: "avd:Pixel_9" } as const;
  const off = registerSurfaceKind("device", { open: () => {}, name: () => "Pixel 9" });
  expect(describeTarget(target).place).toBe("Pixel 9");
  off();
  expect(describeTarget(target).place).toBe("avd:Pixel_9");
});
