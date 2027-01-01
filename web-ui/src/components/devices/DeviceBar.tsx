import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Camera, Columns2, Ellipsis, FlipHorizontal2, RotateCw, X } from "lucide-react";
import type { ApiInstance } from "@/api";
import { CommentToggle, type CommentToggleProps } from "@/components/comments/surface";
import type { Device, DeviceButton } from "@/api/types";
import { PointMenu, type MenuState } from "@/components/layout/GroupTabsStrip";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLayout } from "@/hooks/useLayout";
import { useWorkspaceStore } from "@/hooks/useStore";
import type { BaseRef, CheckoutRef } from "@/lib/baseLayout";
import { statusWord } from "@/lib/devices/format";
import { useDevicesStore } from "@/store/devicesStore";
import { takeScreenshots } from "./actions";
import { useDeviceAgent } from "./agent";
import { barMenuItems } from "./barMenu";
import type { DeviceScreenHandle } from "./DeviceScreen";
import { RecordingChip } from "./RecordingChip";
import { recordingOf } from "./recording";
import type { Mirror } from "./useMirror";

// Android's three keys, drawn as on the phone.
const NavIcon = ({ children }: { children: ReactNode }) => (
  <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);
const BACK = (
  <NavIcon>
    <path d="M16 5 6 12l10 7V5z" />
  </NavIcon>
);
const HOME = (
  <NavIcon>
    <circle cx="12" cy="12" r="7" />
  </NavIcon>
);
const RECENTS = (
  <NavIcon>
    <rect x="6" y="6" width="12" height="12" rx="1" />
  </NavIcon>
);

interface DeviceBarProps {
  api: ApiInstance;
  /** The devices of the tab, and the one in a group that nav keys go to. */
  devices: Device[];
  current: Device;
  /** Where there are tabs: grouping and its settings. */
  tab?: { base: BaseRef; id: string; fit: boolean };
  /** Where screenshots and recordings are saved. */
  checkout: CheckoutRef | null;
  screen: (deviceId: string) => DeviceScreenHandle | null;
  mirror: Mirror;
  /** The kit's "Comment" switch and count; null where there are no comments (Vibes). */
  comment: CommentToggleProps | null;
  /** Full-screen surface only: the leading ✕. */
  onClose?: () => void;
}

export function DeviceBar({ api, devices, current, tab, checkout, screen, mirror, comment, onClose }: DeviceBarProps) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useRef(() => setMenu(null)).current;
  const isMobile = useIsMobile();
  const { setToolPanelTab } = useLayout();
  const group = devices.length > 1;
  const live = devices.filter((d) => d.status === "live");
  const controlled = live.filter((d) => !d.viewOnly);
  const control = controlled.length > 0;
  const android = devices.some((d) => d.platform === "android");
  const rotatable = controlled.filter((d) => d.platform === "android");
  // Rotating would not take over, so it waits until the user has control.
  const agent = useDeviceAgent(current);
  const rotateBlocked = !group && !!agent;
  const rotate = () =>
    rotatable.forEach((d) => {
      if (d.holder?.by !== "agent") screen(d.id)?.input({ type: "rotate" });
    });
  const shot = () => void takeScreenshots(api, live, checkout);

  // The current device gets the key; the screen repeats it on the others while "Do it on all" is on.
  const press = (button: DeviceButton) => {
    // There is no Back on iOS: then only the others get it.
    if (button === "back" && current.platform === "ios") return mirror.source(current)?.action({ type: "press", button });
    screen(current.id)?.input({ type: "press", button });
  };
  // While recording, a phone's bar has no room for the app switcher: ⋯ has it.
  const devicesList = useDevicesStore((s) => s.list);
  const recording = devices.some((d) => recordingOf(devicesList, d.id));
  const key = (label: string, button: DeviceButton, icon: ReactNode) => (
    <button type="button" className="dv-ib" data-nav={button} title={label} aria-label={label} onClick={() => press(button)}>
      {icon}
    </button>
  );

  const openMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = { x: box.left, y: box.bottom };
    const items = barMenuItems({
      api,
      devices,
      current,
      tab,
      checkout,
      at,
      rotate: rotatable.length > 0 ? rotate : null,
      rotateBlocked,
      screenshot: shot,
      keyboard: control && isMobile ? () => screen(current.id)?.openKeyboard() : null,
      appSwitcher: control && onClose && recording && !group ? () => press("recents") : null,
      showList: () => {
        setToolPanelTab("devices");
        // It may have been collapsed from the rail.
        useWorkspaceStore.getState().setDevicesListVisible(true);
      },
    });
    setMenu({ ...at, label: "More actions", items, className: "dv-menu" });
  };

  return (
    <div className="dv-bar cm-bar">
      {onClose ? (
        <button type="button" className="dv-ib" aria-label="Close device" title="Close" onClick={onClose}>
          <X size={15} aria-hidden />
        </button>
      ) : null}
      <span className="dv-app">
        {comment?.active ? (
          <span className="dv-hint">{isMobile ? "Tap or drag a box" : "Click or drag a box"}</span>
        ) : group ? (
          <b>{devices.length} devices</b>
        ) : current.status === "live" || current.status === "disconnected" ? (
          <>
            <b>{current.app ?? current.name}</b>
            {current.screen ? <span>{current.screen}</span> : null}
          </>
        ) : (
          <>
            <b>{current.name}</b>
            <span>{statusWord(current)}</span>
          </>
        )}
      </span>
      <span className="dv-grow" />
      {control ? (
        <span className="dv-nav">
          {android ? key("Back", "back", BACK) : null}
          {key("Home", "home", HOME)}
          {android ? key("Recents", "recents", RECENTS) : group ? null : key("App switcher", "recents", <Columns2 size={15} aria-hidden />)}
        </span>
      ) : null}
      {group ? (
        <button
          type="button"
          className="btn dv-btn dv-btn--ghost dv-mirror"
          title={mirror.disabled ? "Needs element info, which these devices don’t give" : "Repeat every tap, scroll and key on all devices"}
          aria-label="Do it on all"
          aria-pressed={mirror.on}
          disabled={mirror.disabled}
          onClick={mirror.toggle}
        >
          <FlipHorizontal2 size={14} aria-hidden />
          <span>Do it on all</span>
        </button>
      ) : null}
      {rotatable.length > 0 ? (
        <button
          type="button"
          className="dv-ib dv-wide"
          title={rotateBlocked ? "Take over to rotate" : "Rotate"}
          aria-label="Rotate"
          disabled={rotateBlocked}
          onClick={rotate}
        >
          <RotateCw size={15} aria-hidden />
        </button>
      ) : null}
      {live.length > 0 ? (
        <button type="button" className="dv-ib dv-wide" title="Screenshot" aria-label="Screenshot" onClick={shot}>
          <Camera size={15} aria-hidden />
        </button>
      ) : null}
      <RecordingChip api={api} devices={devices} />
      <span className="dv-sep" />
      {comment ? <CommentToggle {...comment} /> : null}
      <button type="button" className="dv-ib" title="More actions" aria-label="More actions" aria-haspopup="menu" onClick={openMenu}>
        <Ellipsis size={15} aria-hidden />
      </button>
      {menu ? <PointMenu menu={menu} onClose={closeMenu} /> : null}
    </div>
  );
}
