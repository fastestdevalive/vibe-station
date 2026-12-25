/** What the list, the bar and the menus do to a device; failures become a toast. */
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import { registerSurfaceKind } from "@/components/comments/surface";
import type { Device, DeviceCaptureRequest } from "@/api/types";
import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import { useWorkspaceStore } from "@/hooks/useStore";
import { artifactTab, deviceTab, type CheckoutRef } from "@/lib/baseLayout";
import { hasContentOpener, openContent } from "@/lib/openContent";
import { showToast } from "@/lib/toast";
import { applyDevice, useDevicesStore } from "@/store/devicesStore";
import { selectDevice, useDeviceUiStore } from "@/store/deviceUiStore";

export const CONTROL_ENDED = "Control of the device ended before that reached it.";

const isPhone = () => !!window.matchMedia?.(MOBILE_QUERY).matches;

/** A tab in the splits; where there are none (phones, canvas), full screen over the workspace. */
export function openDevice(id: string, opts: { split?: boolean } = {}): void {
  selectDevice(id);
  if (!isPhone() && hasContentOpener()) openContent(deviceTab(id), { pin: true, ...opts });
  else useDevicesStore.getState().setSurface(id);
}

/** A device's name; until the list is loaded, the one its id spells (`avd:Pixel_9` is "Pixel 9"). */
function deviceName(id: string): string | undefined {
  const listed = useDevicesStore.getState().list?.devices.find((d) => d.id === id)?.name;
  return listed ?? (id.startsWith("avd:") ? id.slice(4).replace(/_/g, " ") : undefined);
}

// A device tab picks the wanted thread up and opens it on its screen.
registerSurfaceKind("device", {
  open: ({ key, scopeKind, scopeId }) => {
    useDeviceUiStore.setState({ askedScope: { scopeKind, scopeId } });
    openDevice(key);
  },
  name: (t) => deviceName(t.key),
});

export function failed(text: string, error: unknown): void {
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "control_ended") return showToast(CONTROL_ENDED);
  const why =
    code === "tooling_missing"
      ? " Its tools are not installed."
      : code === "held"
        ? " An agent is using it."
        : code === "not_saved"
          ? " Agents are shut out now; saving that will be retried."
          : code === "locked"
            ? " The phone is locked."
            : code === "no_such_device"
              ? " It is gone."
              : "";
  showToast(`${text}${why}`);
}

async function change(run: () => Promise<Device>, error: string): Promise<void> {
  try {
    await applyDevice(run);
  } catch (e) {
    failed(error, e);
  }
}

export const startDevice = (api: ApiInstance, d: Device) => change(() => api.startDevice(d.id), `Couldn't start ${d.name}.`);
/** Asks first when an agent holds the device; the daemon also refuses (`held`) if one took it since. */
export async function stopDevice(api: ApiInstance, d: Device): Promise<void> {
  const ask = () => useDevicesStore.setState({ stopAskId: d.id });
  if (d.holder?.by === "agent") return ask();
  try {
    await applyDevice(() => api.stopDevice(d.id));
  } catch (e) {
    if (e instanceof ApiError && e.code === "held") return ask();
    failed(`Couldn't stop ${d.name}.`, e);
  }
}
export const forceStopDevice = (api: ApiInstance, d: Device) =>
  change(() => api.stopDevice(d.id, true), `Couldn't stop ${d.name}.`);

export const takeDevice = (api: ApiInstance, d: Device) =>
  change(() => api.takeDevice(d.id), `Couldn't take over ${d.name}.`);
export const releaseDevice = (api: ApiInstance, d: Device) =>
  change(() => api.releaseDevice(d.id), `Couldn't release ${d.name}.`);
export const handBackDevice = (api: ApiInstance, d: Device) =>
  change(() => api.handBackDevice(d.id), `Couldn't hand ${d.name} back.`);
export const setAgentsAllowed = (api: ApiInstance, d: Device, allowed: boolean) =>
  change(() => api.setDeviceAgentsAllowed(d.id, allowed), `Couldn't change who can use ${d.name}.`);
export const cancelStart = (api: ApiInstance, d: Device) =>
  change(() => api.cancelDeviceStart(d.id), `Couldn't cancel ${d.name}.`);

/** The checkout the user is in, where captures are saved. */
export function captureScope(preferred?: CheckoutRef | null): DeviceCaptureRequest | null {
  if (preferred && preferred.kind !== "vibe") return { scopeKind: preferred.kind, scopeId: preferred.id };
  const s = useWorkspaceStore.getState();
  if (s.activeWorktreeId) return { scopeKind: "worktree", scopeId: s.activeWorktreeId };
  if (s.activeDirectContextId) return { scopeKind: "project", scopeId: s.activeDirectContextId };
  return null;
}

const toArtifacts = (api: ApiInstance, scope: DeviceCaptureRequest, path: string, text: string) =>
  showToast(text, { action: { label: "Show", run: () => void showArtifact(api, scope, path) } });

export const fileName = (path: string) => path.split("/").pop() ?? path;

/** Saves to the checkout's Artifacts; with no checkout on screen, downloads the pictures instead. */
export async function takeScreenshots(api: ApiInstance, devices: Device[], preferred?: CheckoutRef | null): Promise<void> {
  const scope = captureScope(preferred);
  try {
    if (!scope) {
      for (const d of devices) {
        const href = URL.createObjectURL(await api.fetchDeviceScreenshot(d.id));
        const link = document.createElement("a");
        link.href = href;
        link.download = `${d.name.replace(/\W+/g, "-").toLowerCase()}.png`;
        link.click();
        // The download reads the URL after the click returns.
        setTimeout(() => URL.revokeObjectURL(href), 10_000);
      }
      return;
    }
    const paths: string[] = [];
    for (const d of devices) paths.push((await api.captureDeviceScreenshot(d.id, scope)).path);
    const [first] = paths;
    if (!first) return;
    const what = paths.length > 1 ? `${paths.length} screenshots` : fileName(first);
    toArtifacts(api, scope, first, `Saved ${what} to Artifacts.`);
  } catch (e) {
    failed("Couldn't take a screenshot.", e);
  }
}

export async function showArtifact(api: ApiInstance, scope: DeviceCaptureRequest, path: string) {
  try {
    const { items } = await api.listArtifacts(scope.scopeId, scope.scopeKind);
    const hit = items.find((a) => a.path === path);
    if (!hit) return;
    if (!isPhone() && hasContentOpener()) {
      openContent(artifactTab({ kind: scope.scopeKind, id: scope.scopeId }, hit.id), { pin: true });
      return;
    }
    // Phones: the Files tool, as a tap in the Artifacts list opens it, with the full-screen device out of the way.
    useDevicesStore.getState().setSurface(null);
    const workspace = useWorkspaceStore.getState();
    workspace.revealToolsPane(scope.scopeId, "files");
    workspace.openFileTabNew(scope.scopeId, hit.inRepo ? hit.displayPath : hit.path);
  } catch {
    showToast("Couldn't open Artifacts.");
  }
}
