import { describe, expect, it } from "vitest";
import { EMPTY_NAV, bootNav, frameNav, normalizeInputUrl, openEntry, stepNav } from "./browserNav";

const A = "http://localhost:3000/a";
const B = "http://localhost:3000/b";
const C = "http://localhost:3000/c";

describe("normalizeInputUrl", () => {
  it.each([
    ["localhost:4100", "http://localhost:4100/"],
    ["localhost", "http://localhost/"],
    ["127.0.0.1:80/x?y=1", "http://127.0.0.1/x?y=1"],
    ["[::1]:5173/app", "http://[::1]:5173/app"],
    ["https://localhost:3000", "https://localhost:3000/"],
    ["javascript:alert(1)", null],
    ["example.com:80", null],
  ])("%s", (input, expected) => {
    expect(normalizeInputUrl(input)?.href ?? null).toBe(expected);
  });
});

describe("browser history", () => {
  const urls = (nav: { entries: { url: string }[] }) => nav.entries.map((e) => e.url);

  it("push, replace and pop keep the entries in step with a single-page app", () => {
    let nav = bootNav(openEntry(EMPTY_NAV, A), A, "replace");
    nav = frameNav(nav, "push", B);
    nav = frameNav(nav, "replace", C);
    expect(urls(nav)).toEqual([A, C]);
    expect(stepNav(nav, -1)?.viaFrame).toBe(true);
    expect(frameNav(nav, "pop", A).index).toBe(0);
  });

  it("a followed link adds an entry that Back loads again from the parent", () => {
    const nav = bootNav(frameNav(openEntry(EMPTY_NAV, A), "push", B), C, "push");
    expect(urls(nav)).toEqual([A, B, C]);
    expect(nav.entries.some((e) => e.inFrame)).toBe(false);
    expect(stepNav(nav, -1)?.viaFrame).toBe(false);
  });

  it("location.replace and a page reload keep one entry per page", () => {
    let nav = bootNav(openEntry(EMPTY_NAV, A), B, "push");
    nav = bootNav(nav, C, "replace");
    expect(urls(nav)).toEqual([A, C]);
    nav = bootNav(nav, C, "reload");
    expect(urls(nav)).toEqual([A, C]);
    const back = stepNav(nav, -1)!;
    expect(back.viaFrame).toBe(false);
    expect(back.nav.entries[back.nav.index]?.url).toBe(A);
    expect(bootNav(nav, A, "pop").index).toBe(0);
  });
});
