/**
 * Screen recording. The daemon records, saves to Artifacts and says what is being recorded; this window only remembers
 * what it started, to say where that went when it ends by itself.
 */
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { Device, DeviceList } from "@/api/types";
import type { CheckoutRef } from "@/lib/baseLayout";
import { showToast } from "@/lib/toast";
import { useDevicesStore } from "@/store/devicesStore";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { captureScope, failed, fileName, showArtifact } from "./actions";

/** The daemon's word on the recording of a device. */
export const recordingOf = (list: DeviceList | null | undefined, id: string) => list?.recording?.find((r) => r.id === id);

const forget = (id: string) =>
  useDeviceUiStore.setState((s) => {
    const recording = { ...s.recording };
    delete recording[id];
    return { recording };
  });

export async function startRecording(api: ApiInstance, d: Device, preferred?: CheckoutRef | null): Promise<void> {
  const scope = captureScope(preferred);
  if (!scope) return showToast("Open a worktree or project to save a recording to.");
  try {
    await api.startDeviceRecording(d.id, scope);
    // The list that says so may have arrived before this answer.
    const seen = !!recordingOf(useDevicesStore.getState().list, d.id);
    useDeviceUiStore.setState((s) => ({ recording: { ...s.recording, [d.id]: { since: Date.now(), scope, api, seen } } }));
  } catch (e) {
    failed("Couldn't start recording.", e);
  }
}

/** `cutShort`: the seconds recorded before the device stopped or unplugged. */
export async function stopRecording(api: ApiInstance, id: string, cutShort?: number): Promise<void> {
  // Started here, or anywhere else (another window, or before a reload).
  const mine = useDeviceUiStore.getState().recording[id];
  const listed = recordingOf(useDevicesStore.getState().list, id);
  const from = listed ?? mine?.scope;
  if (!from) return;
  const scope = { scopeKind: from.scopeKind, scopeId: from.scopeId };
  // The daemon reports it as ended while this still waits: that is not a second reason to ask.
  const ended = mine?.ended;
  if (mine) mine.ended = true;
  try {
    const { path } = await api.stopDeviceRecording(id, scope);
    forget(id);
    const what = cutShort === undefined ? fileName(path) : `the first ${cutShort} ${cutShort === 1 ? "second" : "seconds"}`;
    showToast(`Saved ${what} to Artifacts.`, {
      action: { label: "Show", run: () => void showArtifact(api, scope, path) },
    });
  } catch (e) {
    const code = e instanceof ApiError ? e.code : undefined;
    // Someone else stopped it, and was told where it went.
    if (code === "not_recording") return forget(id);
    // A failed one is gone; otherwise it stays, so Stop can be pressed again.
    if (code === "failed") forget(id);
    else if (mine) {
      mine.ended = ended;
      mine.seen = false;
    }
    failed("Couldn't save the recording.", e);
  }
}

/**
 * A recording also ends by itself: the device stops or unplugs, or it reaches the daemon's limit. Ask the daemon what
 * it saved, once.
 */
useDevicesStore.subscribe((state) => {
  if (!state.list) return;
  for (const [id, recording] of Object.entries(useDeviceUiStore.getState().recording)) {
    if (recording.ended) continue;
    if (state.list.devices.find((x) => x.id === id)?.status !== "live") {
      recording.ended = true;
      void stopRecording(recording.api, id, Math.max(1, Math.round((Date.now() - recording.since) / 1000)));
    } else if (recordingOf(state.list, id)) {
      recording.seen = true;
    } else if (recording.seen) {
      recording.ended = true;
      void stopRecording(recording.api, id);
    }
  }
});
