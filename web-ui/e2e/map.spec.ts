import { test, expect, type Page } from "@playwright/test";

/** The mock with the map fixtures (a stack, a merged branch, reporting lines), onboarding done. */
async function openMock(page: Page, query = "") {
  await page.addInitScript(() => localStorage.setItem("vst-mock-map", "1"));
  await page.goto(`/worktree${query}`);
  // The mock starts in onboarding, except under a `?mcp=` scenario.
  await expect(page.getByText(query ? "Proj A" : "Step 1 of 4").first()).toBeAttached();
  await page.evaluate(async () => {
    const { api } = await import("/src/api/index.ts" as string);
    await api.completeOobe();
  });
}

/** Navigate inside the app: a reload would throw away what the mock holds. */
async function visit(page: Page, path: string) {
  await page.evaluate((to) => {
    history.pushState({}, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

async function openMain(page: Page) {
  const expand = page.getByRole("button", { name: "Expand project Proj A", exact: true });
  if (await expand.isVisible()) await expand.click();
  await page.getByRole("link", { name: "Open worktree wt-1" }).click();
  await expect(page.getByTestId("agent-bar")).toBeVisible();
}

const view = (page: Page, name: "Tabs" | "Map") => page.getByTestId("view-switch").getByRole("button", { name });
const stop = (page: Page, id: string) => page.getByTestId(`map-agent-${id}`);
const pane = (page: Page, id: string) => page.locator(`[data-pane-host][data-pane-key="agent:${id}"]`);

type Probed = Element & { __probe?: number };
const probe = (page: Page, id: string) => pane(page, id).evaluate((n) => void ((n as Probed).__probe = 1));
const probed = (page: Page, id: string) => pane(page, id).evaluate((n) => (n as Probed).__probe);

test("map shows branches and agents, opens one beside, and Tabs has the same pane", async ({ page }) => {
  await openMock(page);
  await openMain(page);
  await expect(pane(page, "sess-main")).toBeVisible();
  await probe(page, "sess-main");

  await view(page, "Map").click();
  const map = page.getByRole("group", { name: "Map", exact: true });
  await expect(map).toBeVisible();
  await expect(map.getByText("feat/stack-1").first()).toBeVisible();
  await expect(stop(page, "sess-main")).toBeVisible();
  await expect(stop(page, "sess-stack-1")).toBeAttached();

  await stop(page, "sess-main").click();
  await expect(page.getByTestId("map-pane-close")).toBeVisible();
  await expect(pane(page, "sess-main")).toBeVisible();
  expect(await probed(page, "sess-main")).toBe(1);

  await page.getByTestId("map-pane-close").click();
  await expect(page.getByTestId("map-pane-close")).toHaveCount(0);

  await view(page, "Tabs").click();
  await expect(map).toHaveCount(0);
  await expect(pane(page, "sess-main")).toBeVisible();
  expect(await probed(page, "sess-main")).toBe(1);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  async function openAndClose(page: Page) {
    await view(page, "Map").tap();
    await expect(page.getByRole("group", { name: "Map", exact: true })).toBeVisible();
    await stop(page, "sess-main").tap();
    await expect(pane(page, "sess-main")).toBeVisible();
    // The pane covers the map and may be see-through: nothing of the map is left under it.
    await expect(page.locator(".map-main-col")).toBeHidden();
    await page.getByTestId("map-pane-close").tap();
    await expect(page.getByTestId("map-pane-close")).toHaveCount(0);
    await expect(stop(page, "sess-main")).toBeVisible();
  }

  test("a project's map opens an agent and closes it", async ({ page }) => {
    await openMock(page);
    await visit(page, "/worktree/wt-1");
    await openAndClose(page);
  });

  test("a space's map does the same", async ({ page }) => {
    await openMock(page);
    const id = await page.evaluate(async () => {
      const { api } = await import("/src/api/index.ts" as string);
      const space = await api.createSpace({ name: "Release", members: [{ kind: "session", sessionId: "sess-main" }] });
      return space.id as string;
    });
    await visit(page, `/spaces/${id}`);
    await openAndClose(page);
  });
});

test("a file link beside the map opens the file in Tabs, and Map comes back", async ({ page }) => {
  // `?mcp=agentask` makes agent-2 a Rich Chat agent, whose messages have links.
  await openMock(page, "?mcp=agentask");
  await page.evaluate(async () => {
    const { api } = await import("/src/api/index.ts" as string);
    api.__test.pushChatEvent("sess-agent2", {
      id: "e2e-link",
      sessionId: "sess-agent2",
      ts: new Date().toISOString(),
      provider: "cursor",
      kind: "text",
      role: "assistant",
      text: "The notes are in `README.md`.",
    });
  });
  await openMain(page);
  await view(page, "Map").click();
  await stop(page, "sess-agent2").click();
  const link = pane(page, "sess-agent2").getByText("README.md", { exact: true });
  await expect(link).toBeVisible();
  await probe(page, "sess-agent2");

  await link.click();
  await expect(view(page, "Tabs")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("tab", { name: /README\.md/ })).toBeVisible();

  await view(page, "Map").click();
  await expect(page.getByRole("group", { name: "Map", exact: true })).toBeVisible();
  await expect(page.getByTestId("map-pane-close")).toBeVisible();
  await expect(pane(page, "sess-agent2")).toBeVisible();
  expect(await probed(page, "sess-agent2")).toBe(1);
});

/** A computed style of the first element matching `selector`, which must be there. */
const styleOf = (page: Page, selector: string, prop: string, pseudo?: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((el, [name, of]) => getComputedStyle(el, of || null).getPropertyValue(name!), [prop, pseudo ?? ""]);

const CLEAR = "rgba(0, 0, 0, 0)";
/** Whether a computed colour lets what is behind it through. */
const seeThrough = (colour: string) => colour === CLEAR || /(\/|rgba\([^)]*,)\s*0?\.\d+\)$/.test(colour);

test("map labels stay on one line, drop the status only far out, and sit on their ground without a box", async ({ page }) => {
  await openMock(page);
  await openMain(page);
  await view(page, "Map").click();
  await expect(stop(page, "sess-main")).toBeVisible();

  // A plate is as wide as what it shows: nothing wraps out of sight and widens it.
  expect(await styleOf(page, ".map-label__plate", "flex-wrap")).toBe("nowrap");
  expect(await styleOf(page, ".map-label__status", "flex-shrink")).toBe("99999");

  const zoom = (level: string) => page.locator(".map-world").evaluate((w, to) => void ((w as HTMLElement).dataset.zoom = to), level);
  await zoom("mid");
  expect(await styleOf(page, ".map-label__status", "display")).not.toBe("none");
  expect(await styleOf(page, ".map-label__plate > b", "flex-shrink")).toBe("0");
  expect(await styleOf(page, ".map-stop__nm", "overflow-wrap")).toBe("break-word");
  await zoom("mid far");
  expect(await styleOf(page, ".map-label__status", "display")).toBe("none");
  await zoom("");

  // On the main plate a name takes the plate's tint, in a folder box none: the canvas colour there reads as a
  // black box. The mock has neither, so a tile is put on each ground.
  const name = '[data-testid="map-agent-sess-main"] .map-stop__nm';
  const ground = async (cls: string) => {
    await stop(page, "sess-main").evaluate((el, c) => el.classList.add(c), cls);
    const colour = await styleOf(page, name, "background-color");
    await stop(page, "sess-main").evaluate((el, c) => el.classList.remove(c), cls);
    return colour;
  };
  const canvas = await styleOf(page, name, "background-color");
  const plate = await ground("on-plate");
  expect([canvas, CLEAR]).not.toContain(plate);
  expect(await ground("in-folder")).toBe(CLEAR);
});

test("with a wallpaper the map lets it through, and is solid without one", async ({ page }) => {
  await openMock(page);
  await openMain(page);
  await view(page, "Map").click();
  await stop(page, "sess-main").click();
  await expect(page.getByTestId("map-pane-close")).toBeVisible();

  // The mock has no folder box: one to read its ground from.
  await page.locator(".map-world").evaluate((w) => w.insertAdjacentHTML("beforeend", '<div class="map-fold"></div>'));
  const solid = [".map-topbar", ".map-cv .map-label:not(.map-folder-label) .map-label__plate", ".map-cv .map-fold"];
  for (const sel of solid) expect(seeThrough(await styleOf(page, sel, "background-color")), sel).toBe(false);
  expect(await styleOf(page, ".map-halo", "display")).toBe("none");
  expect(await styleOf(page, ".map-pane", "background-color")).not.toBe(CLEAR);
  expect(await styleOf(page, ".map-pane", "backdrop-filter", "::before")).toBe("none");

  await page.evaluate(() => {
    document.documentElement.dataset.wallpaper = "on";
    // What the app sets with a wallpaper, fixed here.
    document.documentElement.style.setProperty("--wp-sidebar-bg", "rgba(1, 2, 3, 0.5)");
    document.documentElement.style.setProperty("--wp-chrome-alpha", "60%");
  });

  for (const sel of solid) expect(seeThrough(await styleOf(page, sel, "background-color")), sel).toBe(true);
  expect(await styleOf(page, ".map-halo", "display")).toBe("inline");
  expect(await styleOf(page, ".map-link .map-link__casing", "opacity")).toBe("0.3");
  // Loose text keeps a halo of its own on a bright picture.
  expect(await styleOf(page, ".map-cv .map-label b", "text-shadow")).not.toBe("none");
  // The agent pane has the left sidebar's fill and blur, on a layer behind it so popups are not trapped.
  expect(await styleOf(page, ".map-pane", "background-color")).toBe("rgba(1, 2, 3, 0.5)");
  expect(await styleOf(page, ".map-pane", "backdrop-filter", "::before")).toBe(await styleOf(page, ".pane-left-inner", "backdrop-filter"));
  expect(await styleOf(page, ".map-pane", "backdrop-filter")).toBe("none");
  // Nothing of the map lies under it.
  expect(await styleOf(page, ".map-pane", "margin-left")).toBe("0px");
  expect(await styleOf(page, ".map-main-col", "overflow")).toBe("hidden");
  expect(await styleOf(page, ".map-layer", "overflow")).toBe("hidden");
});
