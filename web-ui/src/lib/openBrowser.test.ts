import { describe, expect, it } from "vitest";
import { addTab, agentTab, browserTab, fileTab, normalize, splitGroup, type BaseLayoutV1 } from "@/lib/baseLayout";
import { opensBehind, planBlankTab, planBrowserOpen, type PlanContext } from "./openBrowser";

const CHECKOUT = { kind: "worktree", id: "w1" } as const;
const OTHER = { kind: "worktree", id: "w2" } as const;
const URL_A = "http://localhost:3000/a";

const chat = addTab(agentTab("a1"))(normalize({ version: 1, root: null, groups: {}, tabs: {} }, false));
const page = browserTab(CHECKOUT, { preview: true });
const kept = browserTab(CHECKOUT);
/** Chat on the left; a kept and a preview page tab on the right. */
const split: BaseLayoutV1 = addTab(kept, { groupId: "g_right" })(splitGroup("g_main", "right", page, "g_right")(chat));

const ctx = (layout: BaseLayoutV1, urls: Record<string, string> = {}, checkout: PlanContext["checkout"] = CHECKOUT) => ({
  layout,
  focusedGroupId: "g_main",
  checkout,
  urlOf: (id: string) => urls[id],
});

describe("planBrowserOpen", () => {
  it("goes to the tab already on the full address without reloading it", () => {
    const urls = { [kept.id]: URL_A, [page.id]: "http://localhost:3000/b" };
    expect(planBrowserOpen(ctx(split, urls), URL_A, "link")).toEqual({ action: "show", tabId: kept.id, navigate: false });
  });

  it("finds a restored tab by its saved address before this window has shown it", () => {
    const restored = browserTab(CHECKOUT, { url: URL_A });
    const layout = addTab(restored, { groupId: "g_right" })(split);
    expect(planBrowserOpen(ctx(layout), URL_A, "link")).toEqual({ action: "show", tabId: restored.id, navigate: false });
  });

  it("never lands on another checkout's tab, even one on the address", () => {
    expect(planBrowserOpen(ctx(split, { [kept.id]: URL_A }, OTHER), URL_A, "agent")).toMatchObject({ action: "add" });
  });

  it("otherwise navigates the preview tab of the same checkout, never a kept one", () => {
    const urls = { [kept.id]: URL_A };
    expect(planBrowserOpen(ctx(split, urls), `${URL_A}?q=1`, "agent")).toEqual({
      action: "show",
      tabId: page.id,
      navigate: true,
    });
    expect(planBrowserOpen(ctx(split, urls, OTHER), `${URL_A}?q=1`, "link")).toMatchObject({ action: "add", preview: true });
  });

  it("opens a new kept tab for ⌘-tap and new windows, beside the other pages", () => {
    expect(planBrowserOpen(ctx(split, { [kept.id]: URL_A }), URL_A, "new-tab")).toEqual({
      action: "add",
      preview: false,
      groupId: "g_right",
      split: false,
    });
  });

  it("splits beside the chat when there is nothing to share", () => {
    expect(planBrowserOpen(ctx(chat), URL_A, "link")).toEqual({
      action: "add",
      preview: true,
      groupId: "g_main",
      split: true,
    });
    const withFile = splitGroup("g_main", "right", fileTab(CHECKOUT, "r.html"), "g_files")(chat);
    expect(planBrowserOpen(ctx(withFile), URL_A, "link")).toMatchObject({ groupId: "g_files", split: false });
  });
});

describe("planBlankTab", () => {
  it("reuses the focused split's blank tab, else adds one there", () => {
    expect(planBlankTab(ctx(split))).toEqual({ action: "add", groupId: "g_main" });
    const right = { ...ctx(split, { [kept.id]: URL_A }), focusedGroupId: "g_right" };
    expect(planBlankTab(right)).toEqual({ action: "show", tabId: page.id });
  });
});

describe("opensBehind", () => {
  it("never covers what the user types into", () => {
    expect(opensBehind(true, "agent")).toBe(true);
    expect(opensBehind(true, "file")).toBe(false);
    expect(opensBehind(false, "agent")).toBe(false);
  });
});
