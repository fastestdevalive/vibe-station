import { describe, expect, it } from "vitest";
import type { DownloadedFile, UpdateStatus } from "@/api/types";
import { updateActions, type ActionCaps, type ActionFlags } from "./updateActions";

const D: DownloadedFile = {
  version: "1.2.3",
  kind: "dmg",
  path: "/Users/u/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg",
  sha256: "a".repeat(64),
  size: 48_000_000,
};

const OFFER: UpdateStatus = {
  current: "1.0.0",
  latest: "1.2.3",
  behindCount: 1,
  updateAvailable: true,
  skipped: [],
  installMethod: "dmg",
  targets: [{ method: "dmg", path: "/Applications/vibe-station.app", auto: false }],
  autoCheck: true,
  platform: "macos-aarch64",
  noAsset: false,
  releaseUrl: "https://example.test/r",
};

const STATES: Record<string, Partial<UpdateStatus>> = {
  available: {},
  skipped: { skipped: ["1.2.3"] },
  noAsset: { noAsset: true },
  installing: { install: { stage: "downloading", pct: 10, startedBy: "ui" } },
  verifying: { install: { stage: "verifying", pct: 100, startedBy: "ui" } },
  restartApp: { restartPending: { kind: "app", version: "1.2.3" } },
  restartDaemon: { restartPending: { kind: "daemon", version: "1.2.3" } },
  manual: { downloaded: D },
  manualDeb: { downloaded: { ...D, kind: "deb" } },
  manualUnknownKind: { downloaded: { ...D, kind: "msi" as never } },
  manualSteps: { lastResult: { version: "1.2.3", updated: [], manual: [{ kind: "text", text: "do it" }] } },
  done: { lastResult: { version: "1.2.3", updated: ["/bin/vst"], manual: [] } },
  error: { lastError: { kind: "install", reason: "write_failed", message: "x" } },
};

const HOST: ActionCaps = { canInstall: true, canDownload: true, canOpen: true };
const REMOTE: ActionCaps = { canInstall: true, canDownload: true, canOpen: false };
const PHONE: ActionCaps = { canInstall: false, canDownload: true, canOpen: false };
const VIEWER: ActionCaps = { canInstall: false, canDownload: false, canOpen: false };
const CAPS: ActionCaps[] = [HOST, REMOTE, PHONE, VIEWER];
const FLAGS: ActionFlags[] = [{}, { openFailed: true }, { opened: "install" }];

describe("updateActions", () => {
  it("never offers more than a primary and a secondary button, and never a lone secondary", () => {
    for (const [name, over] of Object.entries(STATES)) {
      for (const caps of CAPS) {
        for (const flags of FLAGS) {
          const m = updateActions({ ...OFFER, ...over }, caps, flags);
          const label = `${name} ${JSON.stringify(caps)} ${JSON.stringify(flags)}`;
          expect(m.primary, label).toBeDefined();
          if (m.secondary) expect(m.primary, label).toBeDefined();
          expect([m.primary, m.secondary].filter(Boolean).length, label).toBeLessThanOrEqual(2);
        }
      }
    }
  });

  const ids = (m: ReturnType<typeof updateActions>) => [m.primary?.id, m.secondary?.id, ...m.links.map((l) => l.id)];

  it("available: Update now + Later, Skip is a link", () => {
    const m = updateActions(OFFER, HOST);
    expect(m.title).toBe("Update available");
    expect(m.primary?.label).toBe("Update now");
    expect(m.secondary?.label).toBe("Later");
    expect(ids(m)).toEqual(["update", "later", "skip"]);
  });

  it("available, skipped: Update anyway + Unskip link", () => {
    expect(ids(updateActions({ ...OFFER, ...STATES.skipped }, HOST))).toEqual(["update", "later", "unskip"]);
  });

  it("available, download-only viewer: Download on host + Close", () => {
    expect(ids(updateActions(OFFER, PHONE))).toEqual(["download_host", "close"]);
  });

  it("downloaded on the host: Install + Later, Show in Finder and Skip links", () => {
    const m = updateActions({ ...OFFER, ...STATES.manual }, HOST);
    expect(m.title).toBe("Ready to install");
    expect(ids(m)).toEqual(["install_pkg", "later", "reveal", "skip"]);
    expect(m.links[0]?.label).toBe("Show in Finder");
    expect(m.subtitle).toBe("Downloaded and verified ✓ · 48 MB");
  });

  it("downloaded deb: the reveal link says folder", () => {
    expect(updateActions({ ...OFFER, ...STATES.manualDeb }, HOST).links[0]?.label).toBe("Show in folder");
  });

  it("downloaded and skipped: the link is Unskip", () => {
    const m = updateActions({ ...OFFER, ...STATES.manual, skipped: ["1.2.3"] }, HOST);
    expect(m.links.map((l) => l.id)).toEqual(["reveal", "unskip"]);
  });

  it("after Install opened the package: Done only", () => {
    expect(ids(updateActions({ ...OFFER, ...STATES.manual }, HOST, { opened: "install" }))).toEqual([
      "done",
      undefined,
      "reveal",
      "skip",
    ]);
  });

  it("file gone: Download again + Close, no other links", () => {
    const m = updateActions({ ...OFFER, ...STATES.manual }, HOST, { openFailed: true });
    expect(m.title).toBe("Download needed");
    expect(ids(m)).toEqual(["download_again", "close"]);
  });

  it("off-host viewer: a single Close, no open actions or Download again", () => {
    for (const caps of [REMOTE, PHONE, VIEWER]) {
      const m = updateActions({ ...OFFER, ...STATES.manual }, caps);
      expect(m.primary?.id).toBe("close");
      expect(m.secondary).toBeUndefined();
      expect(m.links.map((l) => l.id)).not.toContain("reveal");
    }
  });

  it("an unknown package kind is never opened", () => {
    expect(ids(updateActions({ ...OFFER, ...STATES.manualUnknownKind }, HOST))[0]).toBe("close");
  });

  it("installing: Cancel while downloading, Close afterwards", () => {
    expect(ids(updateActions({ ...OFFER, ...STATES.installing }, HOST))).toEqual(["cancel", undefined]);
    expect(ids(updateActions({ ...OFFER, ...STATES.verifying }, HOST))[0]).toBe("close");
    expect(ids(updateActions({ ...OFFER, ...STATES.installing }, PHONE))[0]).toBe("close");
  });

  it("restart pending: app Done; daemon Restart + Later; read-only Close", () => {
    expect(ids(updateActions({ ...OFFER, ...STATES.restartApp }, HOST))[0]).toBe("done");
    expect(ids(updateActions({ ...OFFER, ...STATES.restartDaemon }, HOST))).toEqual(["restart", "later"]);
    expect(ids(updateActions({ ...OFFER, ...STATES.restartDaemon }, VIEWER))[0]).toBe("close");
  });

  it("error: Retry + Close; no asset: View release + Close; done: Done", () => {
    expect(ids(updateActions({ ...OFFER, ...STATES.error }, HOST))).toEqual(["retry", "close"]);
    expect(ids(updateActions({ ...OFFER, ...STATES.noAsset }, HOST))).toEqual(["view_release", "close"]);
    expect(ids(updateActions({ ...OFFER, ...STATES.done }, HOST))[0]).toBe("done");
  });
});
