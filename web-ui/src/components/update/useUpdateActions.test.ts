import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";
import * as updateApi from "@/api/update";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import type { UpdateStatus } from "@/api/types";
import { useUpdateActions } from "./useUpdateActions";

const S: UpdateStatus = {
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
};

describe("useUpdateActions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useUpdateStore.setState({ status: S });
  });

  it("install(true) forces and replaces the store snapshot", async () => {
    const next = { ...S, install: { stage: "downloading" as const, pct: 1, startedBy: "ui" as const } };
    const install = vi.spyOn(updateApi, "installUpdate").mockResolvedValue(next);
    const { result } = renderHook(() => useUpdateActions());
    await act(async () => result.current.install(true));
    expect(install).toHaveBeenCalledWith({ force: true });
    expect(useUpdateStore.getState().status).toEqual(next);
  });

  it("a gone file marks openFailed and re-reads the snapshot; another error does neither", async () => {
    const open = vi.spyOn(updateApi, "openDownloaded");
    const check = vi
      .spyOn(updateApi, "fetchUpdateStatus")
      .mockResolvedValue({ ...S, canInstall: true, canDownload: true, canOpen: true } as never);
    const { result } = renderHook(() => useUpdateActions());
    open.mockRejectedValueOnce(new ApiError("x", 409, "download_missing"));
    await act(async () => result.current.open("install"));
    expect(result.current.openFailed).toBe(true);
    expect(result.current.actionError).toBeTruthy();
    expect(check).toHaveBeenCalledWith(false);
    check.mockClear();
    open.mockRejectedValueOnce(new ApiError("x", 422, "cannot_open_on_host"));
    await act(async () => result.current.open("install"));
    expect(result.current.openFailed).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });

  it("a request error surfaces its copy and clears busy", async () => {
    vi.spyOn(updateApi, "installUpdate").mockRejectedValue(new ApiError("x", 422, "no_asset"));
    const { result } = renderHook(() => useUpdateActions());
    await act(async () => result.current.install());
    expect(result.current.actionError).toContain("No prebuilt");
    expect(result.current.busy).toBe(false);
  });
});
