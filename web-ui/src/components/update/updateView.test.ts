import { describe, it, expect } from "vitest";
import type { DownloadedFile, UpdateStatus } from "@/api/types";
import {
  chipView,
  dialogState,
  dialogTitle,
  formatVersion,
  isInstalledDone,
  isKnownDownloadKind,
  isLatestSkipped,
  restartPendingIsLatest,
  rolledBackRetry,
} from "./updateView";

const BASE: UpdateStatus = {
  current: "1.0.0",
  behindCount: 0,
  updateAvailable: false,
  skipped: [],
  installMethod: "curl",
  targets: [],
  autoCheck: true,
  platform: "linux-x86_64",
  noAsset: false,
};
const OFFER: UpdateStatus = { ...BASE, updateAvailable: true, latest: "1.2.3" };
const RESULT = { version: "1.2.3", updated: ["/bin/vst"], manual: [] };

describe("formatVersion", () => {
  it("always shows release versions with a v prefix and dev builds verbatim", () => {
    expect(formatVersion("1.2.3")).toBe("v1.2.3");
    expect(formatVersion("v1.2.3")).toBe("v1.2.3");
    expect(formatVersion("1.2.3-rc.1")).toBe("v1.2.3-rc.1");
    expect(formatVersion("dev")).toBe("dev");
    expect(formatVersion("")).toBe("");
  });
});

describe("chipView priority", () => {
  const cases: Array<[string, UpdateStatus, string | null]> = [
    ["nothing to show", BASE, null],
    ["update available", OFFER, "available"],
    [
      "rolled back beats available",
      { ...OFFER, rolledBack: { failedVersion: "1.2.3", at: "t" } as UpdateStatus["rolledBack"] },
      "rolled-back",
    ],
    [
      "restart pending beats rolled back",
      {
        ...OFFER,
        rolledBack: { failedVersion: "1.2.3", at: "t" } as UpdateStatus["rolledBack"],
        restartPending: { kind: "daemon", version: "1.2.3" },
      },
      "restart",
    ],
    [
      "installing beats restart pending",
      {
        ...OFFER,
        restartPending: { kind: "daemon", version: "1.2.3" },
        install: { stage: "downloading", pct: 5, startedBy: "ui" },
      },
      "installing",
    ],
  ];
  it.each(cases)("%s", (_name, status, state) => {
    expect(chipView(status, true, null)?.state ?? null).toBe(state);
  });

  it("hides the available chip for a skipped, reminded or installed-elsewhere version only", () => {
    expect(chipView({ ...OFFER, skipped: ["1.2.3"] }, true, null)).toBeNull();
    expect(chipView(OFFER, true, "1.2.3")).toBeNull();
    expect(chipView(OFFER, true, "1.2.4")?.state).toBe("available");
    expect(chipView({ ...OFFER, lastResult: RESULT }, true, null)).toBeNull();
  });

  it("offers the inline skip button only to installers, and labels versions with a v", () => {
    expect(chipView(OFFER, true, null)).toMatchObject({ showSkip: true, label: "Update v1.2.3" });
    expect(chipView(OFFER, false, null)?.showSkip).toBe(false);
  });

  it("shows a stage label, never a backwards 0%, before the download starts", () => {
    const view = chipView({ ...OFFER, install: { stage: "installing", pct: 0, startedBy: "ui" } }, true, null);
    expect(view?.label).not.toContain("0%");
  });
});

describe("status predicates", () => {
  it("rolledBackRetry only when the failed version is the one on offer", () => {
    const rb = { failedVersion: "1.2.3", at: "t" } as UpdateStatus["rolledBack"];
    expect(rolledBackRetry({ ...OFFER, rolledBack: rb })).toBe(true);
    expect(rolledBackRetry({ ...OFFER, latest: "1.3.0", rolledBack: rb })).toBe(false);
    expect(rolledBackRetry(OFFER)).toBe(false);
  });

  it("isLatestSkipped, restartPendingIsLatest and isInstalledDone", () => {
    expect(isLatestSkipped({ ...OFFER, skipped: ["1.2.3"] })).toBe(true);
    expect(isLatestSkipped(OFFER)).toBe(false);
    expect(restartPendingIsLatest({ ...OFFER, restartPending: { kind: "daemon", version: "1.2.3" } })).toBe(true);
    expect(isInstalledDone({ ...OFFER, lastResult: RESULT })).toBe(true);
    expect(isInstalledDone({ ...OFFER, lastResult: { ...RESULT, manual: [{ kind: "text", text: "x" }] } })).toBe(false);
  });
});

describe("dialogState order", () => {
  it("picks the first matching state", () => {
    const err = { kind: "install", reason: "offline", message: "m" } as UpdateStatus["lastError"];
    expect(dialogState({ ...OFFER, noAsset: true, install: { stage: "preflight", pct: 0, startedBy: "ui" } })).toBe("no_asset");
    expect(dialogState({ ...OFFER, install: { stage: "preflight", pct: 0, startedBy: "ui" } })).toBe("installing");
    expect(dialogState({ ...OFFER, restartPending: { kind: "app", version: "1.2.3" } })).toBe("restart_pending");
    expect(dialogState({ ...OFFER, lastResult: { ...RESULT, manual: [{ kind: "text", text: "x" }] } })).toBe("manual");
    expect(dialogState({ ...OFFER, lastResult: RESULT })).toBe("done");
    expect(dialogState({ ...OFFER, lastError: err })).toBe("error");
    expect(dialogState(OFFER)).toBe("available");
  });

  it("titles each state with its name; versions are v-prefixed where shown", () => {
    expect(dialogTitle(OFFER)).toBe("Update available");
    expect(dialogTitle({ ...OFFER, lastResult: RESULT })).toBe("v1.2.3 installed");
    expect(dialogTitle({ ...OFFER, install: { stage: "preflight", pct: 0, startedBy: "ui" } })).toBe("Updating…");
  });
});

describe("downloaded package", () => {
  const D: DownloadedFile = {
    version: "1.2.3",
    kind: "dmg",
    path: "/Users/u/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg",
    sha256: "a".repeat(64),
    size: 1,
  };
  const DEB_RESULT = {
    version: "1.2.3",
    updated: [],
    debPath: "/d/x.deb",
    manual: [
      { kind: "command" as const, text: "sudo apt install /d/x.deb", compat: true },
      { kind: "text" as const, text: "Then quit and relaunch vibe-station.", compat: true },
    ],
  };

  it("a verified saved package outranks an install error; an error alone is an error", () => {
    const lastError = { kind: "install" as const, reason: "checksum_mismatch" as const, message: "x" };
    expect(dialogState({ ...OFFER, downloaded: D })).toBe("manual");
    expect(dialogState({ ...OFFER, downloaded: D, lastError })).toBe("manual");
    expect(dialogState({ ...OFFER, lastError })).toBe("error");
  });

  it("manual steps without a saved package are titled Manual update required", () => {
    const status: UpdateStatus = {
      ...OFFER,
      lastResult: { version: "1.2.3", updated: [], manual: [{ kind: "text", text: "Update foo manually." }] },
    };
    expect(dialogState(status)).toBe("manual");
    expect(dialogTitle(status)).toBe("Manual update required");
  });

  it("is not 'installed' while a package is waiting", () => {
    expect(isInstalledDone({ ...OFFER, downloaded: D, lastResult: RESULT })).toBe(false);
  });

  it("titles a download-only status as ready to install", () => {
    expect(dialogTitle({ ...OFFER, downloaded: D })).toBe("Ready to install");
    expect(dialogTitle({ ...OFFER, downloaded: D }, true)).toBe("Download needed");
  });

  it("drops the legacy deb steps once the download is gone", () => {
    expect(dialogState({ ...OFFER, lastResult: DEB_RESULT })).toBe("available");
    expect(
      dialogState({
        ...OFFER,
        lastResult: {
          ...DEB_RESULT,
          manual: [...DEB_RESULT.manual, { kind: "text", text: "Update foo manually." }],
        },
      }),
    ).toBe("manual");
  });

  it("drops steps by the compat flag, never by their text", () => {
    const sameText = { kind: "command" as const, text: "sudo apt install /d/x.deb" };
    const status: UpdateStatus = { ...OFFER, lastResult: { ...DEB_RESULT, manual: [sameText] } };
    // Same text as the compat step but not flagged: a real step, shown.
    expect(dialogState(status)).toBe("manual");
  });

  it("knows only dmg and deb", () => {
    expect(isKnownDownloadKind("dmg")).toBe(true);
    expect(isKnownDownloadKind("deb")).toBe(true);
    expect(isKnownDownloadKind("msi")).toBe(false);
  });

  it("a dmg result whose only step is the compat step shows the download view", () => {
    const status: UpdateStatus = {
      ...OFFER,
      downloaded: D,
      lastResult: {
        version: "1.2.3",
        updated: ["/bin/vst"],
        manual: [{ kind: "text", text: `Downloaded and verified ${D.path}`, compat: true }],
        downloaded: D,
      },
    };
    expect(dialogState(status)).toBe("manual");
    expect(dialogTitle(status)).toBe("Ready to install");
  });
});
