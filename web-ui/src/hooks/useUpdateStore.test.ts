import { beforeEach, describe, expect, it } from "vitest";
import type { UpdateCheckResponse } from "@/api/types";
import { useUpdateStore } from "./useUpdateStore";

const STATUS: UpdateCheckResponse = {
  current: "1.0.0",
  latest: "1.2.3",
  behindCount: 1,
  updateAvailable: true,
  skipped: [],
  installMethod: "dmg",
  targets: [],
  autoCheck: true,
  platform: "macos-aarch64",
  noAsset: false,
  canInstall: false,
};

describe("useUpdateStore.setFromCheck", () => {
  beforeEach(() => {
    useUpdateStore.setState({ status: null, canInstall: false, canDownload: false, canOpen: false });
  });

  it("lifts canDownload out of the status", () => {
    useUpdateStore.getState().setFromCheck({ ...STATUS, canInstall: false, canDownload: true });
    const s = useUpdateStore.getState();
    expect(s.canDownload).toBe(true);
    expect(s.canInstall).toBe(false);
    expect(s.status).not.toHaveProperty("canDownload");
    expect(s.status).not.toHaveProperty("canInstall");
  });

  it("falls back to canInstall when an older daemon omits canDownload", () => {
    useUpdateStore.getState().setFromCheck({ ...STATUS, canInstall: true });
    expect(useUpdateStore.getState().canDownload).toBe(true);
    useUpdateStore.getState().setFromCheck({ ...STATUS, canInstall: false });
    expect(useUpdateStore.getState().canDownload).toBe(false);
  });

  it("lifts canOpen out of the status", () => {
    useUpdateStore.getState().setFromCheck({ ...STATUS, canInstall: true, canOpen: false });
    const s = useUpdateStore.getState();
    expect(s.canOpen).toBe(false);
    expect(s.canInstall).toBe(true);
    expect(s.status).not.toHaveProperty("canOpen");
  });

  it("falls back to canInstall when an older daemon omits canOpen", () => {
    useUpdateStore.getState().setFromCheck({ ...STATUS, canInstall: true });
    expect(useUpdateStore.getState().canOpen).toBe(true);
    useUpdateStore.getState().setFromCheck({ ...STATUS, canInstall: false });
    expect(useUpdateStore.getState().canOpen).toBe(false);
  });
});
