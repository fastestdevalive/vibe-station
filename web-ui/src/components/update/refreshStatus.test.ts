import { beforeEach, describe, expect, it, vi } from "vitest";
import * as updateApi from "@/api/update";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import type { UpdateStatus } from "@/api/types";
import { refreshUpdateStatus } from "./refreshStatus";

const S: UpdateStatus = {
  current: "1.0.0",
  behindCount: 0,
  updateAvailable: true,
  latest: "1.2.3",
  skipped: [],
  installMethod: "deb",
  targets: [],
  autoCheck: true,
  platform: "linux-x86_64",
  noAsset: false,
};

describe("refreshUpdateStatus", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("reads without force and replaces the snapshot (a deleted download drops out)", async () => {
    useUpdateStore.setState({
      status: { ...S, downloaded: { version: "1.2.3", kind: "deb", path: "/d/x.deb", sha256: "a", size: 1 } },
    });
    const fetch = vi
      .spyOn(updateApi, "fetchUpdateStatus")
      .mockResolvedValue({ status: S, canInstall: true, canDownload: true, canOpen: true } as never);
    await refreshUpdateStatus();
    expect(fetch).toHaveBeenCalledWith(false);
    expect(useUpdateStore.getState().status?.downloaded).toBeUndefined();
  });

  it("keeps the last snapshot on error", async () => {
    useUpdateStore.setState({ status: S });
    vi.spyOn(updateApi, "fetchUpdateStatus").mockRejectedValue(new Error("offline"));
    await refreshUpdateStatus();
    expect(useUpdateStore.getState().status).toEqual(S);
  });
});
