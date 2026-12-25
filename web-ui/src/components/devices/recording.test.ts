import { describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import { dismissToast, getToast } from "@/lib/toast";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { useDevicesStore } from "@/store/devicesStore";
import { stopRecording } from "./recording";

const recordingWith = (stopDeviceRecording: () => Promise<{ path: string }>) => {
  const api = { stopDeviceRecording } as unknown as ApiInstance;
  useDevicesStore.setState({ list: null });
  useDeviceUiStore.setState({ recording: { d: { since: 0, scope: { scopeKind: "worktree", scopeId: "w" }, api } } });
  return api;
};

describe("stopRecording", () => {
  it("keeps the recording when stopping fails, so it can be retried", async () => {
    const api = recordingWith(vi.fn().mockRejectedValue(new TypeError("offline")));
    await stopRecording(api, "d");
    expect(useDeviceUiStore.getState().recording.d).toBeDefined();
  });

  it("collects one that stopped by itself at the daemon's limit", async () => {
    const stop = vi.fn().mockResolvedValue({ path: "/a/x.mp4" });
    recordingWith(stop);
    const device = { id: "d", name: "D", kind: "emulator" as const, platform: "android" as const, status: "live" as const };
    const list = { machine: "m", devices: [device], notices: [] };
    useDevicesStore.setState({ list: { ...list, recording: [{ id: "d", since: 0, scopeKind: "worktree" as const, scopeId: "w" }] } });
    expect(stop).not.toHaveBeenCalled();
    useDevicesStore.setState({ list });
    await vi.waitFor(() => expect(useDeviceUiStore.getState().recording.d).toBeUndefined());
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("forgets one the daemon no longer has", async () => {
    const api = recordingWith(vi.fn().mockRejectedValue(new ApiError("Not recording", 409, "not_recording")));
    await stopRecording(api, "d");
    expect(useDeviceUiStore.getState().recording.d).toBeUndefined();
  });

  it("says nothing when another window stopped it first", async () => {
    const api = recordingWith(vi.fn().mockRejectedValue(new ApiError("Not recording", 409, "not_recording")));
    dismissToast();
    await stopRecording(api, "d");
    expect(getToast()).toBeNull();
  });

  it("stops one this window didn't start, as after a reload", async () => {
    const stop = vi.fn().mockResolvedValue({ path: "/a/x.mp4" });
    const api = recordingWith(stop);
    useDeviceUiStore.setState({ recording: {} });
    useDevicesStore.setState({ list: { machine: "m", devices: [], notices: [], recording: [{ id: "d", since: 0, scopeKind: "worktree" as const, scopeId: "w" }] } });
    await stopRecording(api, "d");
    expect(stop).toHaveBeenCalledWith("d", { scopeKind: "worktree", scopeId: "w" });
  });
});
