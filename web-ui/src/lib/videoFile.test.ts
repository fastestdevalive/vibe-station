import { describe, expect, it } from "vitest";
import { isVideoPath, videoFilePath, videoLocation } from "./videoFile";

describe("isVideoPath", () => {
  it("accepts mp4/webm/mov case-insensitively", () => {
    for (const p of ["a.mp4", "dir/b.WEBM", "/abs/c.Mov", "x.y/z.mp4?t=1"]) expect(isVideoPath(p)).toBe(true);
  });
  it("rejects others", () => {
    for (const p of ["a.png", "a.mp4.txt", "mp4", "dir.mp4/readme", "a.mkv", ""]) expect(isVideoPath(p)).toBe(false);
  });
});

describe("videoFilePath", () => {
  it("encodes relative segments and drops leading slashes", () => {
    expect(videoFilePath("/out dir/a b.mp4", false)).toBe("out%20dir/a%20b.mp4");
  });
  it("sends an absolute path as one encoded segment", () => {
    expect(videoFilePath("/tmp/a.mp4", true)).toBe("%2Ftmp%2Fa.mp4");
  });
});

describe("videoLocation", () => {
  it("gives one key however the path is written", () => {
    for (const path of ["demo/a.mp4", "./demo//a.mp4", "demo/x/../a.mp4", "/repo/./demo/a.mp4"]) {
      expect(videoLocation(path, { root: "/repo/" }).key).toBe("demo/a.mp4");
    }
    expect(videoLocation("../a.mp4", { submodule: "lib/sub" }).key).toBe("lib/a.mp4");
    expect(videoLocation("/repo/../tmp/a.mp4", { root: "/repo" })).toMatchObject({ key: "/tmp/a.mp4", absolute: true });
  });
});
