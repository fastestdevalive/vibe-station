import type { ReactNode } from "react";
import { Eye, Hand, LoaderCircle, Lock, Pause, SquareMousePointer, TriangleAlert, Unplug } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Device } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { ACTION_TEXT } from "@/lib/devices/format";
import type { StreamPhase } from "@/lib/devices/stream";
import { handBackDevice, startDevice, takeDevice } from "./actions";
import { useDeviceAgent, useSessionName } from "./agent";

/** Stream errors (`/ws/device`, plus the viewer's own `no_decoder`) in words. */
const STREAM_ERRORS: Record<string, string> = {
  too_many_streams: "Too many live devices. Close one to watch this.",
  not_live: "This device isn’t running, so there is no video.",
  failed: "The video stopped. Close the device and open it again.",
  tooling_missing: "The tools needed to show this screen aren’t installed.",
  unsupported: "This device can’t stream its screen.",
  no_decoder: "This browser can’t show the video.",
};

/** The one line above a screen; at most one, first match wins. */
export function DeviceStrip({
  api,
  device,
  phase,
  error,
  pictureAt,
  flash,
  comment,
}: {
  api: ApiInstance;
  device: Device;
  phase: StreamPhase;
  error: string | null;
  /** When the picture on screen was taken (it stopped updating). */
  pictureAt: string;
  /** Bumped when an input was not sent, to draw the eye here. */
  flash: number;
  /** What commenting on this screen is doing; absent where there are no comments. */
  comment?: {
    frame: { at: string; saved?: { number: number } } | null;
    /** "Comment" is on. */
    mode: boolean;
    noInfo: boolean;
    /** A new comment's box is open. */
    writing: boolean;
    onLive: () => void;
  };
}) {
  const agent = useDeviceAgent(device);
  const paused = useSessionName(device.holder?.by === "user" ? device.holder.pausedSessionId : undefined);
  const strip = (
    icon: ReactNode,
    text: ReactNode,
    warn = false,
    button?: { label: string; run: () => void; primary?: boolean },
    frozen = false,
  ) => (
    // Keyed by the flash count so the animation starts again.
    <div key={flash} className={`dv-strip${warn ? " dv-strip--warn" : ""}${frozen ? " dv-strip--frozen" : ""}${flash ? " dv-strip--flash" : ""}`} role="status">
      {icon}
      <span className="dv-strip__text">{text}</span>
      {button ? (
        <button type="button" className={`btn ${button.primary ? "btn--primary" : "btn--secondary"} dv-btn`} onClick={button.run}>
          {button.label}
        </button>
      ) : null}
    </div>
  );

  if (device.status === "disconnected") {
    return strip(
      <Unplug size={13} aria-hidden />,
      <>
        <b>{device.name} disconnected.</b> This is its last frame, from {pictureAt}. It comes back by itself when you plug
        it in.
      </>,
      true,
    );
  }
  const frame = comment?.frame;
  if (device.status !== "live") {
    if (!frame) return null;
    const stopped = device.status === "stopped";
    return strip(
      <Pause size={13} aria-hidden />,
      <>
        <b>
          {device.name} {stopped ? "is stopped." : "is not ready."}
        </b>{" "}
        Saved frame from {frame.at}.
      </>,
      false,
      stopped ? { label: "Start", run: () => void startDevice(api, device) } : undefined,
      true,
    );
  }
  if (error) {
    return strip(<TriangleAlert size={13} aria-hidden />, STREAM_ERRORS[error] ?? "The video stopped.", true);
  }
  if (phase === "reconnecting" && !frame) {
    return strip(
      <LoaderCircle size={13} className="dv-spin" aria-hidden />,
      <>
        <b>Reconnecting.</b> This picture is from {pictureAt}.
      </>,
    );
  }
  if (device.locked && !frame) {
    return strip(
      <Lock size={13} aria-hidden />,
      <>
        <b>{device.name} is locked.</b> Unlock it on the phone.
      </>,
    );
  }
  if (device.appClosed) {
    return strip(<TriangleAlert size={13} aria-hidden />, <b>{device.app ?? "The app"} closed by itself.</b>, true);
  }
  if (frame) {
    const saved = frame.saved;
    return strip(
      <Pause size={13} aria-hidden />,
      saved ? (
        <>
          <b>Saved frame</b> from comment {saved.number}, {frame.at}. The device has moved on.
        </>
      ) : (
        <>
          <b>Frozen at {frame.at}</b> The device keeps running.
        </>
      ),
      false,
      { label: "Back to live", run: comment.onLive, primary: !comment.writing },
      true,
    );
  }
  if (agent) {
    return strip(
      agent.session ? <SessionHarnessIcon session={agent.session} size={12} /> : null,
      <>
        <b>{agent.name}</b> is driving{agent.action ? `: ${ACTION_TEXT[agent.action]}` : ""}
      </>,
      false,
      { label: "Take over", run: () => void takeDevice(api, device) },
    );
  }
  // A hold with no paused agent has no strip; the ⋯ menu releases it.
  if (paused) {
    return strip(
      <Hand size={13} aria-hidden />,
      <>
        <b>You’re driving.</b> {paused} is paused.
      </>,
      false,
      { label: "Hand back", run: () => void handBackDevice(api, device) },
    );
  }
  if (device.viewOnly) {
    return strip(
      <Eye size={13} aria-hidden />,
      <>
        <b>View only.</b> Tapping and typing need a one-time setup.
      </>,
    );
  }
  if (comment?.mode) {
    return strip(
      <SquareMousePointer size={13} aria-hidden />,
      comment.noInfo ? (
        <>
          <b>No element info from this app.</b> Click a point or drag a box to comment.
        </>
      ) : (
        <>
          <b>Live.</b> The frame freezes when you start a comment.
        </>
      ),
    );
  }
  return null;
}
