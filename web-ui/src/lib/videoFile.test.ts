import { describe, expect, it } from "vitest";
import { isVideoPath, videoFilePath } from "./videoFile";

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
