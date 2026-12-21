import { describe, expect, it } from "vitest";
import { getPathRefType, tokenize, type Segment } from "./tokenizeRefs";

const links = (segs: Segment[]) => segs.filter((s) => s.kind === "link").map((s) => s.text);
const hrefs = (segs: Segment[]) => segs.flatMap((s) => (s.kind === "link" ? [s.href] : []));

describe("tokenize (Phase 4: paths and the line-start rule)", () => {
  it("round-trips: segments concatenate back to the input", () => {
    const text = "see src/a.rs:12 and (docs/x.md), then a.ts.\nsrc/b.rs:3:use y";
    expect(tokenize(text).map((s) => s.text).join("")).toBe(text);
  });

  it("links the path of grep output with no space after the second colon", () => {
    const segs = tokenize("src/a.rs:12:use x");
    expect(links(segs)).toEqual(["src/a.rs:12"]);
    expect(hrefs(segs)[0]).toBe("vst://open?path=src%2Fa.rs&line=12");
    expect(segs.map((s) => s.text).join("")).toBe("src/a.rs:12:use x");
  });

  it("links the path:line:col of a rustc arrow", () => {
    const segs = tokenize("  --> src/a.rs:12:5");
    expect(links(segs)).toEqual(["src/a.rs:12:5"]);
  });

  it("applies the line-start rule to each line, not mid-line", () => {
    expect(links(tokenize("a\nsrc/a.rs:12:use x"))).toEqual(["src/a.rs:12"]);
    expect(links(tokenize("see src/a.rs:12:use x"))).toEqual([]);
  });

  it("links a range", () => {
    const segs = tokenize("read src/a.rs:10-20 now");
    expect(links(segs)).toEqual(["src/a.rs:10-20"]);
    expect(hrefs(segs)[0]).toContain("line=10&end=20");
  });

  it("does not link and/or, urls or versions", () => {
    expect(links(tokenize("and/or"))).toEqual([]);
    expect(links(tokenize("see https://example.com/x/y.html ok"))).toEqual([]);
    expect(links(tokenize("version 1.2.3 released"))).toEqual([]);
  });

  it("caps links per block", () => {
    const text = Array.from({ length: 5 }, (_, i) => `src/f${i}.rs`).join(" ");
    expect(links(tokenize(text, { maxLinks: 2 }))).toEqual(["src/f0.rs", "src/f1.rs"]);
  });
});

describe("tokenize folders (Phase 5)", () => {
  it("5.T3 bare text: `src/lib/` links, `docs/` and `src/lib` do not", () => {
    expect(links(tokenize("open src/lib/ now"))).toEqual(["src/lib/"]);
    expect(links(tokenize("open docs/ now"))).toEqual([]);
    expect(links(tokenize("open src/lib now"))).toEqual([]);
    expect(links(tokenize("either and/or"))).toEqual([]);
  });

  it("5.T3 inline code allows one segment", () => {
    expect(getPathRefType("docs/", { inline: true })).toBe("dir");
    expect(getPathRefType("docs/")).toBeNull();
    expect(getPathRefType("web-ui/src/lib/", { inline: true })).toBe("dir");
  });

  it("a folder link is a plain vst://open (no line)", () => {
    expect(hrefs(tokenize("see src/lib/ ok"))[0]).toBe("vst://open?path=src%2Flib%2F");
  });

  it("a host with a trailing slash is not a folder", () => {
    expect(getPathRefType("example.com/x/", { inline: true })).toBeNull();
    expect(links(tokenize("https://github.com/a/b/"))).toEqual([]);
  });
});

describe("tokenize session / worktree ids (Phase 6)", () => {
  it("emits candidate vst://session and vst://worktree links", () => {
    const segs = tokenize("see vs-243-a-0123abcd and vs-243, ok");
    expect(hrefs(segs)).toEqual(["vst://session?id=vs-243-a-0123abcd", "vst://worktree?id=vs-243"]);
    expect(segs.map((s) => s.text).join("")).toBe("see vs-243-a-0123abcd and vs-243, ok");
  });

  it("files win over ids and plain words stay text", () => {
    expect(links(tokenize("src/a.rs hello world"))).toEqual(["src/a.rs"]);
  });

  it("id candidates have their own cap and never spend the file-link budget", () => {
    const segs = tokenize("utf-8 utf-8 utf-8 src/a.rs", { maxLinks: 1, maxEntities: 2 });
    expect(links(segs)).toEqual(["utf-8", "utf-8", "src/a.rs"]);
  });
});

describe("tokenize commits and #N (Phase 7)", () => {
  it("7.T3 `#123` and `PR #7` link; bare `#7`, `#333333`, a heading `# Title`, `#abc123` do not", () => {
    expect(hrefs(tokenize("see #123 now"))).toEqual(["vst://ref?n=123"]);
    expect(hrefs(tokenize("merged PR #7."))).toEqual(["vst://ref?n=7"]);
    expect(hrefs(tokenize("fixes #3, closes #4"))).toEqual(["vst://ref?n=3", "vst://ref?n=4"]);
    expect(hrefs(tokenize("pull request #2"))).toEqual(["vst://ref?n=2"]);
    expect(hrefs(tokenize("(#45)"))).toEqual(["vst://ref?n=45"]);
    for (const text of ["item #7", "colour #333333", "# Title", "tag #abc123", "PR\n#7", "x#12"]) {
      expect(hrefs(tokenize(text)), text).toEqual([]);
    }
  });

  it("7.T3 a short sha with a digit and a letter links; no-digit words, numbers and UUIDs do not", () => {
    expect(hrefs(tokenize("commit abc1234 and 0123abcdef0123abcdef0123abcdef0123abcdef"))).toEqual([
      "vst://commit?sha=abc1234",
      "vst://commit?sha=0123abcdef0123abcdef0123abcdef0123abcdef",
    ]);
    for (const text of ["deadbeef", "defaced", "1234567", "123e4567-e89b-12d3-a456-426614174000", "ABC1234", "abc123", "https://x.io/abc1234"]) {
      expect(hrefs(tokenize(text)), text).toEqual([]);
    }
  });

  it("commit and ref candidates use the entity cap, not the file budget", () => {
    const segs = tokenize("abc1234 abc1235 src/a.rs", { maxLinks: 1, maxEntities: 1 });
    expect(links(segs)).toEqual(["abc1234", "src/a.rs"]);
  });
});
