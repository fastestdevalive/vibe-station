import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.removeItem("vibestation:workspace"));
});

test("an agent drives a device; take over, then hand back", async ({ page }) => {
  await page.goto("/worktree");
  // The mock starts in onboarding. Same module instance as the app's (the dev server serves it).
  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await page.evaluate(async () => {
    const { api } = await import("/src/api/index.ts" as string);
    await api.completeOobe();
  });
  await page.getByRole("link", { name: "Open recent agent main" }).first().click();
  await page.getByRole("button", { name: "Toggle tool panel" }).click();
  await page.getByRole("button", { name: "Devices", exact: true }).click();
  const list = page.getByRole("complementary", { name: "Devices" });
  const row = list.getByRole("button", { name: /Pixel 9/ });
  await row.click();
  const screen = page.getByRole("application", { name: /Pixel 9 screen/ });
  await expect(screen).toBeVisible();

  await page.evaluate(async () => {
    const { api } = await import("/src/api/index.ts" as string);
    api.__devices.drive("avd:Pixel_9", "sess-agent2");
  });
  const strip = page.getByRole("status").filter({ hasText: "agent-2" });
  await expect(strip).toContainText("agent-2 is driving");
  await expect(row.getByRole("img", { name: "agent-2 is driving" })).toBeVisible();

  await strip.getByRole("button", { name: "Take over" }).click();
  await expect(strip).toContainText("You’re driving. agent-2 is paused.");
  await expect(row.getByRole("img", { name: "agent-2 is driving" })).toHaveCount(0);

  await strip.getByRole("button", { name: "Hand back" }).click();
  await expect(strip).toContainText("agent-2 is driving");

  // A press on the screen takes over too.
  await screen.click();
  await expect(strip).toContainText("agent-2 is paused.");
});

test("compare two devices, repeat a tap on both, then split them again", async ({ page }) => {
  await page.goto("/worktree");
  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await page.evaluate(async () => {
    const { api } = await import("/src/api/index.ts" as string);
    await api.completeOobe();
    api.__devices.patch("sim:IPHONE-17", { status: "live", rotation: 0, app: "Daytrips", screen: "Trips" });
  });
  await page.getByRole("link", { name: "Open recent agent main" }).first().click();
  await page.getByRole("button", { name: "Toggle tool panel" }).click();
  await page.getByRole("button", { name: "Devices", exact: true }).click();
  const list = page.getByRole("complementary", { name: "Devices" });
  await list.getByRole("button", { name: /Pixel 9/ }).click();
  const pixel = page.getByRole("application", { name: /Pixel 9 screen/ });
  await expect(pixel).toBeVisible();

  const phone = list.getByRole("button", { name: /iPhone 17/ });
  await phone.hover();
  await phone.getByRole("button", { name: "Compare with the open device" }).click();
  const iphone = page.getByRole("application", { name: /iPhone 17 screen/ });
  await expect(iphone).toBeVisible();
  await expect(page.getByRole("tab", { name: /Pixel 9 \+ 1/ })).toBeVisible();

  const mirror = page.getByRole("button", { name: "Do it on all" });
  await expect(mirror).toHaveAttribute("aria-pressed", "false");
  await mirror.click();
  const box = (await pixel.boundingBox())!;
  // The first row of the list.
  await pixel.click({ position: { x: box.width / 2, y: box.height * 0.25 } });
  await expect(pixel).toHaveAccessibleName("Pixel 9 screen, Trip");
  await expect(iphone).toHaveAccessibleName("iPhone 17 screen, Trip");

  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Split into separate tabs" }).click();
  await expect(page.getByRole("tab", { name: "iPhone 17" })).toBeVisible();
  await expect(mirror).toHaveCount(0);
});

test("comment on a device: the frame freezes, the comment is sent and its row stays", async ({ page }) => {
  await page.goto("/worktree");
  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await page.evaluate(async () => {
    const { api } = await import("/src/api/index.ts" as string);
    await api.completeOobe();
    // Comments attach to a Rich Chat agent; the mock's agents start in terminals.
    await api.setSessionChannel("sess-main", "json");
  });
  await page.getByRole("link", { name: "Open recent agent main" }).first().click();
  await page.getByRole("button", { name: "Toggle tool panel" }).click();
  await page.getByRole("button", { name: "Devices", exact: true }).click();
  await page.getByRole("complementary", { name: "Devices" }).getByRole("button", { name: /Pixel 9/ }).click();
  const screen = page.getByRole("application", { name: /Pixel 9 screen/ });
  await expect(screen).toBeVisible();

  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "The frame freezes when you start a comment." })).toBeVisible();
  const box = (await screen.boundingBox())!;
  // The first row of the list, through the comment layer.
  await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.25);
  const editor = page.getByRole("dialog", { name: "New comment" });
  await expect(editor).toContainText("Kyoto temples");
  await expect(page.getByRole("img", { name: "Frozen frame" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Frozen at" })).toBeVisible();

  // Up to the element around it and back, as Alt+Up / Alt+Down.
  await editor.getByRole("button", { name: "Comment on the containing element" }).click();
  await expect(editor).not.toContainText("Kyoto temples");
  await editor.getByRole("button", { name: "Comment on the inner element" }).click();
  await expect(editor).toContainText("Kyoto temples");

  await editor.getByRole("textbox").fill("Make this row taller");
  await editor.getByRole("button", { name: "Add comment" }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Frozen frame" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Comment 1, / })).toBeVisible();

  // The row under the chat names the device, and opens the thread on its screen.
  const row = page.locator(".cm-row").filter({ hasText: "Make this row taller" });
  await row.click();
  await expect(page.getByRole("dialog", { name: "Comment 1" })).toContainText("Make this row taller");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /Show the comment list, 1 open/ }).click();
  const comments = page.getByRole("complementary", { name: "Comments" });
  await expect(comments).toContainText("Make this row taller");
  await comments.getByRole("button", { name: /^Send 1 to / }).click();
  await expect(comments.getByRole("button", { name: /^Send 1 to / })).toHaveCount(0);
  await expect(comments).toContainText("Make this row taller");
  await expect(comments).not.toContainText("Not sent");
});

test("phone: the device bar fits while recording with comments", async ({ page }) => {
  await page.goto("/worktree");
  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await page.evaluate(async () => {
    const { api } = await import("/src/api/index.ts" as string);
    await api.completeOobe();
    await api.setSessionChannel("sess-main", "json");
  });
  await page.getByRole("link", { name: "Open recent agent main" }).first().click();
  await page.getByRole("button", { name: "Toggle tool panel" }).click();
  await page.getByRole("button", { name: "Devices", exact: true }).click();
  await page.getByRole("complementary", { name: "Devices" }).getByRole("button", { name: /Pixel 9/ }).click();
  const screen = page.getByRole("application", { name: /Pixel 9 screen/ });
  await expect(screen).toBeVisible();
  // One comment, so the bar has its count.
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const box = (await screen.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.25);
  const editor = page.getByRole("dialog", { name: "New comment" });
  await editor.getByRole("textbox").fill("Taller");
  await editor.getByRole("button", { name: "Add comment" }).click();
  await expect(editor).toHaveCount(0);
  await page.getByRole("button", { name: "Comment", exact: true }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(async () => {
    const { useDevicesStore } = await import("/src/store/devicesStore.ts" as string);
    useDevicesStore.getState().setSurface("avd:Pixel_9");
  });
  const bar = page.getByRole("dialog", { name: "Device" }).locator(".dv-bar");
  await bar.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Record" }).click();
  await expect(bar.getByRole("button", { name: /^Stop recording/ })).toBeVisible();
  await expect(bar.getByRole("button", { name: /comment list, 1 open/ })).toBeVisible();

  for (const width of [414, 412, 393, 390, 375, 360]) {
    await page.setViewportSize({ width, height: 844 });
    for (const button of await bar.locator("button:visible").all()) {
      const b = (await button.boundingBox())!;
      expect(b.x + b.width, `${await button.getAttribute("aria-label")} at ${width}`).toBeLessThanOrEqual(width);
      expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(44);
    }
  }
});
