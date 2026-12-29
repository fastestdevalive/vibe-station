import { describe, it, expect } from "vitest";
import { classifyLink, entityHref, isSafeHref, linkUrlTransform } from "./classifyLink";

const BLOCKED = ["javascript:alert(1)", "java\tscript:x", "java%09script:x", " JAVASCRIPT:x", "data:text/html,x", "vbscript:x", "blob:x", "slack://x", "ssh://h"];

describe("classifyLink", () => {
  it.each(BLOCKED)("blocks %j", (href) => {
    expect(classifyLink(href)).toEqual({ kind: "blocked", reason: expect.any(String) });
  });

  it.each([
    // line ranges; a reversed / non-numeric end is dropped
    ["vst://open?path=a.rs&line=10&end=20", { kind: "file", path: "a.rs", line: 10, endLine: 20 }],
    ["vst://open?path=a.rs&line=10&end=5", { kind: "file", path: "a.rs", line: 10 }],
    ["vst://open?path=a.rs&line=10&end=x1", { kind: "file", path: "a.rs", line: 10 }],
    ["a.rs:10-20", { kind: "file", path: "a.rs", line: 10, endLine: 20 }],
    ["src/a.rs#L10-L20", { kind: "file", path: "src/a.rs", line: 10, endLine: 20 }],
    ["src/a.rs#L10-20", { kind: "file", path: "src/a.rs", line: 10, endLine: 20 }],
    ["a.rs:20-10", { kind: "file", path: "a.rs", line: 20 }],
    ["a.rs:42:7", { kind: "file", path: "a.rs", line: 42, col: 7 }],
    // vst://open; a worktree prefix may start with a digit
    ["vst://open?path=a%20b.md&line=3&worktree=vs-12", { kind: "file", path: "a b.md", line: 3, worktreeId: "vs-12" }],
    ["vst://open?path=a.md&worktree=3e-1", { kind: "file", path: "a.md", worktreeId: "3e-1" }],
    // file://, path refs; app routes are just paths
    ["file:///x/y.md", { kind: "file", path: "/x/y.md" }],
    ["plan.md:42", { kind: "file", path: "plan.md", line: 42 }],
    ["C:\\x\\a.rs", { kind: "file", path: "C:\\x\\a.rs" }],
    ["/worktree/vs-1", { kind: "file", path: "/worktree/vs-1" }],
    ["foo", { kind: "file", path: "foo" }],
    // web, system schemes, anchors
    ["//e.com", { kind: "external", url: "https://e.com/" }],
    ["https://example.com", { kind: "external", url: "https://example.com/" }],
    ["http://0.0.0.0:8080/x", { kind: "local-dev-url", url: "http://localhost:8080/x" }],
    // bare host:port is a URL, not file `127.0.0.1` line 3000
    ["127.0.0.1:3000", { kind: "local-dev-url", url: "http://127.0.0.1:3000/" }],
    ["0.0.0.0:3000/x", { kind: "local-dev-url", url: "http://localhost:3000/x" }],
    ["mailto:a@b.c", { kind: "system-scheme", url: "mailto:a@b.c" }],
    ["tel:+1", { kind: "system-scheme", url: "tel:+1" }],
    ["#user-content-fn-1", { kind: "anchor", id: "user-content-fn-1" }],
    // entity verbs
    ["vst://session?id=vs-243-a-0123abcd", { kind: "session", id: "vs-243-a-0123abcd" }],
    ["vst://worktree?id=vs-243", { kind: "worktree", id: "vs-243" }],
    ["vst://commit?sha=abc1234", { kind: "commit", sha: "abc1234" }],
    ["vst://ref?n=123", { kind: "forge-ref", number: 123 }],
  ])("classifies %s", (href, target) => {
    expect(classifyLink(href)).toEqual(target);
  });

  it.each(["../x", "a%2Fb", "a.b", "a b"])("drops an unsafe vst://open worktree param %j", (bad) => {
    expect(classifyLink(`vst://open?path=a.md&worktree=${bad}`)).toEqual({ kind: "file", path: "a.md" });
  });

  it.each([
    "vst://evil",
    "file://evil/x",
    // malformed session / worktree ids
    "vst://session?id=../x", "vst://session?id=abc", "vst://worktree?id=../x", "vst://worktree?id=243", "vst://session", "vst://worktree?id=",
    // malformed sha / issue number
    "vst://commit?sha=zz", "vst://commit?sha=abc12", "vst://commit?sha=ABC1234", "vst://commit?sha=abc1234;rm", "vst://commit",
    "vst://ref?n=abc", "vst://ref?n=1234567", "vst://ref?n=", "vst://ref",
  ])("blocks malformed %s", (href) => {
    expect(classifyLink(href).kind).toBe("blocked");
  });

  // `fd…` / `fc…` / `fe80…` only mean local for IPv6 literals, not for ordinary hostnames
  it.each(["https://fdroid.org", "https://fcc.gov", "https://fd.io", "https://fe80.example"])("classifies %s as external", (url) =>
    expect(classifyLink(url).kind).toBe("external"),
  );
  it.each(["http://[fd00::1]:3000/", "http://[fc00::1]/", "http://[fe80::1]/"])("classifies %s as a local dev URL", (url) =>
    expect(classifyLink(url).kind).toBe("local-dev-url"),
  );

  it.each(["http://[::1]:3000", "http://192.168.1.5", "http://foo.local", "http://100.101.1.1", "localhost:3000", "http://localhost:3000", "http://127.0.0.1:5173/x"])(
    "classifies %s as a local dev URL",
    (url) => expect(classifyLink(url).kind).toBe("local-dev-url"),
  );
});

describe("isSafeHref", () => {
  it.each(["plan.md:42", "vst://open?path=a", "./a", "#x", "//e.com"])("allows %j", (href) => expect(isSafeHref(href)).toBe(true));
  it.each(BLOCKED)("rejects %j", (href) => expect(isSafeHref(href)).toBe(false));
});

describe("linkUrlTransform", () => {
  it("sanitises non-href keys with react-markdown's default transform", () => {
    expect(linkUrlTransform("javascript:alert(1)", "src")).toBe("");
    expect(linkUrlTransform("https://e.com/a.png", "src")).toBe("https://e.com/a.png");
    expect(linkUrlTransform("javascript:alert(1)", "href")).toBeNull();
  });

  it("a project link round-trips any id the daemon allows and blocks path-like ones", () => {
    expect(classifyLink(entityHref("project", "R&D app"))).toEqual({ kind: "project", id: "R&D app" });
    for (const id of ["", ".", "..", "a/b", "a\\b"]) expect(classifyLink(entityHref("project", id)).kind, id).toBe("blocked");
  });
});
