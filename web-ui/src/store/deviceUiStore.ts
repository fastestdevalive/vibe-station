/** What the device tabs remember in this window only (none of it is the daemon's state). */
import { create } from "zustand";
import type { ApiInstance } from "@/api";
import type { ArtifactScopeKind, DeviceAppearance, DeviceCaptureRequest } from "@/api/types";
import type { MenuState } from "@/components/layout/GroupTabsStrip";

export interface Recording {
  since: number;
  scope: DeviceCaptureRequest;
  api: ApiInstance;
  /** The daemon has listed it as recording. */
  seen?: boolean;
  /** The daemon was asked for the file. */
  ended?: boolean;
}

interface DeviceUiState {
  /** The device of a group that nav keys go to (and that a narrow group shows). */
  currentId: string | null;
  /** "Do it on all", by tab id. Off until switched on. */
  mirror: Record<string, boolean>;
  /** The look last asked of a device; the daemon does not report it. */
  appearance: Record<string, DeviceAppearance>;
  /** Recordings started in this window; what is recording at all is in the device list. */
  recording: Record<string, Recording>;
  /** A follow-up menu ("Show side by side with", "Appearance…"). */
  subMenu: MenuState | null;
  /** Devices whose screen shows a frozen frame (they keep running). */
  frozen: Record<string, boolean>;
  /** An unfinished comment asked for by "Back to it" (its thread id); the device's cell takes it. */
  resumeId: string | null;
  /** The checkout of the comment last asked for; a Space's device tab shows that one's comments. */
  askedScope: { scopeKind: ArtifactScopeKind; scopeId: string } | null;
  /** The checkout picked for new comments in a Space's device tab. */
  pickedScope: { scopeKind: ArtifactScopeKind; scopeId: string } | null;
  /** Devices that "Open a link" is being typed for. */
  linkIds: string[] | null;
}

export const useDeviceUiStore = create<DeviceUiState>()(() => ({
  currentId: null,
  mirror: {},
  appearance: {},
  recording: {},
  frozen: {},
  subMenu: null,
  linkIds: null,
  resumeId: null,
  askedScope: null,
  pickedScope: null,
}));

export const selectDevice = (currentId: string) => useDeviceUiStore.setState({ currentId });

export const setFrozen = (id: string, on: boolean) =>
  useDeviceUiStore.setState((s) => (!!s.frozen[id] === on ? s : { frozen: { ...s.frozen, [id]: on } }));

export const toggleMirror = (tabId: string) =>
  useDeviceUiStore.setState((s) => ({ mirror: { ...s.mirror, [tabId]: !s.mirror[tabId] } }));
