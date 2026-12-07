import { describe, expect, it } from "vitest";
import { classifyChatSrc } from "./chatImageSrc";

describe("classifyChatSrc", () => {
  it.each([
    ["https://x.test/a.png", { kind: "remote", url: "https://x.test/a.png" }],
    ["http://x.test/a.png", { kind: "remote", url: "http://x.test/a.png" }],
    ["//cdn.test/a.png", { kind: "remote", url: "//cdn.test/a.png" }],
    ["data:image/png;base64,AAAA", { kind: "remote", url: "data:image/png;base64,AAAA" }],
    ["shots/a.png", { kind: "local", path: "shots/a.png", absolute: false }],
    ["./shots/a.png", { kind: "local", path: "./shots/a.png", absolute: false }],
    ["/private/tmp/x/a.png", { kind: "local", path: "/private/tmp/x/a.png", absolute: true }],
    ["my%20shot.png", { kind: "local", path: "my shot.png", absolute: false }],
    ["a.png?v=1#frag", { kind: "local", path: "a.png", absolute: false }],
    ["100%.png", { kind: "local", path: "100%.png", absolute: false }],
  ])("%s", (src, expected) => {
    expect(classifyChatSrc(src)).toEqual(expected);
  });

  it.each(["", "   ", undefined, "file:///tmp/a.png", "javascript:alert(1)", "data:text/html,<b>", "C:\\a\\b.png", "?x"])(
    "unsupported: %s",
    (src) => {
      expect(classifyChatSrc(src)).toEqual({ kind: "unsupported" });
    },
  );
});
