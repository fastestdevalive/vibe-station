import { test, expect, type Page } from "@playwright/test";

async function openMain(page: Page) {
  await page.goto("/worktree");
  // The mock starts in onboarding. Same module instance as the app's (the dev server serves it).
  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await page.evaluate(async () => {
    const { api } = await import("/src/api/index.ts" as string);
    await api.completeOobe();
  });
  await page.getByRole("button", { name: "Expand project Proj A", exact: true }).click();
  await page.getByRole("link", { name: "Open worktree wt-1" }).click();
}

test("an agent alone in its view has a bar and no tab strip", async ({ page }) => {
  await openMain(page);
  await expect(page.getByTestId("agent-bar").getByText("main", { exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "main" })).toHaveCount(0);
});

test("the place in the agent bar switches agents", async ({ page }) => {
  await openMain(page);
  const bar = page.getByTestId("agent-bar");
  await bar.getByRole("button", { name: /^Agents in / }).click();
  await page.getByRole("menuitem", { name: "agent-2" }).click();
  await expect(bar.getByText("agent-2", { exact: true })).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("Modes menu opens from footer button", async ({ page }) => {
  await page.goto("/worktree");
  await page.getByRole("button", { name: /Modes/i }).click();
  await expect(page.getByRole("dialog", { name: /Modes/i })).toBeVisible();
});
