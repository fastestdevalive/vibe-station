/**
 * Headless E2E verify for GitLab SCM wiring.
 * Default: http://localhost:7190 (dev sandbox). Set VST_VERIFY_URL to override.
 *
 * API: doctor gitlab-* checks (mock-contract parity).
 * Browser: Settings → Doctor + worktree VCS MR banner (live GET .../pr in UI).
 */
import { chromium } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.VST_VERIFY_URL ?? "http://localhost:7190";
const SKIP_VCS = process.env.VST_SKIP_VCS_E2E === "1";
const WORKTREE_ID = process.env.VST_VERIFY_WORKTREE_ID;
const PROJECT_ID = process.env.VST_VERIFY_PROJECT_ID ?? "gitlab-test-project";
const OUT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.vibekit/feature-plans/done/gitlab/screenshots",
);

async function ensureOobe() {
  const oobe = await fetch(`${BASE}/api/oobe/state`).then((r) => r.json());
  if (oobe.completed) return;
  await fetch(`${BASE}/api/oobe/step1`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      defaultProjectsDir: oobe.defaultProjectsDir ?? "/home/vst/projects",
    }),
  });
  await fetch(`${BASE}/api/oobe/detect-and-bundle`, { method: "POST" });
  await fetch(`${BASE}/api/oobe/complete`, { method: "POST" });
}

async function resolveWorktreeId() {
  if (WORKTREE_ID) return WORKTREE_ID;
  const worktrees = await fetch(`${BASE}/api/worktrees`).then((r) => r.json());
  const wt = worktrees.find((w) => w.projectId === PROJECT_ID);
  if (!wt) {
    throw new Error(
      `no worktree for project ${PROJECT_ID} — set VST_VERIFY_WORKTREE_ID or VST_SKIP_VCS_E2E=1`,
    );
  }
  return wt.id;
}

async function verifyDoctorPage(page, report) {
  await page.goto(`${BASE}/settings/doctor`, { waitUntil: "networkidle" });
  await page.getByText(/gitlab/i).first().waitFor({ timeout: 30_000 });
  const doctorShot = path.join(OUT, "01-doctor-gitlab-rows.png");
  await page.screenshot({ path: doctorShot, fullPage: false });
  report.browser.doctorScreenshot = doctorShot;
}

/**
 * Open the desktop tools rail → Version Control and assert the live MR banner.
 */
async function verifyVcsMrBanner(page, worktreeId, report) {
  const prRes = await fetch(`${BASE}/api/worktrees/${worktreeId}/pr`).then((r) => r.json());
  if (prRes.kind !== "pr" || !prRes.pr?.number) {
    throw new Error(`worktree ${worktreeId} has no open MR: ${JSON.stringify(prRes)}`);
  }
  const mrNumber = prRes.pr.number;
  report.api.worktreePr = { worktreeId, kind: prRes.kind, number: mrNumber };

  await page.goto(`${BASE}/worktree/${worktreeId}`, { waitUntil: "networkidle", timeout: 90_000 });
  await page.locator("#workspace-layout").waitFor({ timeout: 30_000 });

  const rail = page.getByTestId("tools-rail-column");
  if (!(await rail.isVisible())) {
    await page.getByRole("button", { name: /Toggle tool panel/i }).click();
    await rail.waitFor({ state: "visible", timeout: 15_000 });
  }

  await page.getByRole("button", { name: "Version Control" }).click();
  const prBanner = page.locator("a.vcs-pr");
  await prBanner.waitFor({ state: "visible", timeout: 30_000 });

  const title = await prBanner.getAttribute("title");
  const expectedTitle = new RegExp(`Open MR #${mrNumber} on GitLab`, "i");
  if (!title || !expectedTitle.test(title)) {
    throw new Error(`vcs-pr title mismatch: got ${title ?? "null"}`);
  }

  const vcsShot = path.join(OUT, "02-worktree-vcs-mr.png");
  await page.screenshot({ path: vcsShot, fullPage: false });
  report.browser.vcsMrScreenshot = vcsShot;
  report.browser.vcsMr = {
    worktreeId,
    title,
    text: (await prBanner.innerText()).slice(0, 200),
  };
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const report = { base: BASE, api: {}, browser: {} };

  const health = await fetch(`${BASE}/health`);
  report.api.health = health.status;
  if (!health.ok) throw new Error(`health ${health.status}`);

  await ensureOobe();

  const doctor = await fetch(`${BASE}/api/doctor`).then((r) => r.json());
  const checks = doctor.checks ?? doctor.items ?? [];
  const gitlab = Object.fromEntries(
    checks
      .filter((c) => c.name?.startsWith("gitlab"))
      .map((c) => [c.name, { status: c.status, message: c.message }]),
  );
  report.api.gitlabDoctor = gitlab;
  if (!gitlab["gitlab-cli"] || !gitlab["gitlab-auth"]) {
    throw new Error("doctor missing gitlab-* checks");
  }
  if (gitlab["gitlab-auth"].status !== "ok" && gitlab["gitlab-auth"].status !== "warn") {
    throw new Error(`gitlab-auth not ok: ${gitlab["gitlab-auth"].message}`);
  }
  // Env-token auth (plan-06) does not require glab in the image — warn only.
  if (gitlab["gitlab-cli"].status !== "ok") {
    report.api.gitlabDoctor["gitlab-cli"].optional = true;
  }

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  await verifyDoctorPage(page, report);

  if (!SKIP_VCS) {
    const worktreeId = await resolveWorktreeId();
    await verifyVcsMrBanner(page, worktreeId, report);
  } else {
    report.browser.vcsMr = { skipped: true };
  }

  await browser.close();

  const reportPath = path.join(OUT, "verify-report.json");
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});