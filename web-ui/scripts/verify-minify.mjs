/**
 * Headless UI verification for compact tool blocks.
 * Default: http://localhost:7188 (dev sandbox — not the user's live instance).
 */
import { chromium } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.VST_VERIFY_URL ?? "http://localhost:7188";
const OUT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.vibekit/feature-plans/done/minify/screenshots",
);

async function main() {
  await mkdir(OUT, { recursive: true });
  const report = { base: BASE, steps: [], api: {} };

  const oobe = await fetch(`${BASE}/api/oobe/state`).then((r) => r.json());
  if (!oobe.completed) {
    await fetch(`${BASE}/api/oobe/step1`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultProjectsDir: oobe.defaultProjectsDir ?? "/home/vst/projects" }),
    });
    await fetch(`${BASE}/api/oobe/detect-and-bundle`, { method: "POST" });
    await fetch(`${BASE}/api/oobe/complete`, { method: "POST" });
  }

  const before = await fetch(`${BASE}/api/settings`).then((r) => r.json());
  report.api.beforeCompactToolBlocks = before.compactToolBlocks ?? false;

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

  await page.goto(`${BASE}/settings/appearance`, { waitUntil: "networkidle" });
  await page.getByText("Minimize code changes").waitFor({ timeout: 30000 });

  const offShot = path.join(OUT, "01-appearance-compact-off.png");
  await page.screenshot({ path: offShot, fullPage: false });
  report.steps.push({ step: "appearance_loaded", screenshot: offShot });

  const compactSection = page.locator("div").filter({ hasText: /^Minimize code changes/ }).first();
  await compactSection.getByRole("radio", { name: "On" }).click();
  await page.waitForTimeout(600);

  const onShot = path.join(OUT, "02-appearance-compact-on.png");
  await page.screenshot({ path: onShot, fullPage: false });
  report.steps.push({ step: "toggled_on", screenshot: onShot });

  await browser.close();

  const after = await fetch(`${BASE}/api/settings`).then((r) => r.json());
  report.api.afterCompactToolBlocks = after.compactToolBlocks;

  report.api.patchReset = await fetch(`${BASE}/api/settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ compactToolBlocks: false }),
  }).then((r) => r.json());

  const reportPath = path.join(OUT, "verify-report.json");
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});