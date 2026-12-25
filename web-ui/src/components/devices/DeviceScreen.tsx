/**
 * The live picture and everything done to it: touch, wheel and keys. Streams only while it can be seen. What is typed
 * and what is shown are never logged.
 */
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type Ref,
} from "react";
import type { ApiInstance } from "@/api";
import type { Device, DeviceAction, DevicePoint } from "@/api/types";
import { keyAction } from "@/lib/devices/input";
import { mseSink, sinkKind, webCodecsSink } from "@/lib/devices/sinks";
import { createDeviceStream, type DeviceStream, type StreamPhase } from "@/lib/devices/stream";
import { screenRatio } from "@/lib/devices/format";
import { showToast } from "@/lib/toast";
import { useDevicesStore } from "@/store/devicesStore";
import { CONTROL_ENDED } from "./actions";
import { useDeviceAgent } from "./agent";
import type { MirrorSource } from "./useMirror";
import { useScreenTouch } from "./useScreenTouch";

export interface DeviceScreenHandle {
  input(action: DeviceAction): void;
  /** Opens the phone's keyboard; what is typed goes to the device. */
  openKeyboard(): void;
  /** Draws a tap that was made from elsewhere ("Do it on all"). */
  ripple(at: DevicePoint): void;
  /** The element the picture is drawn in (comments are placed over it). */
  element(): HTMLElement | null;
  /** The picture on screen now, as a PNG; null = nothing drawn yet. */
  snapshot(): Promise<{ blob: Blob; size: { w: number; h: number } } | null>;
  /** A wheel or drag at a client point, from a layer that lies over the screen. */
  scroll(dx: number, dy: number, at: { x: number; y: number }): void;
}

interface DeviceScreenProps {
  api: ApiInstance;
  device: Device;
  /** false = the picture is stale or the device cannot be touched: a press only reports `onBlocked`. */
  interactive: boolean;
  onBlocked: () => void;
  onPhase: (phase: StreamPhase) => void;
  onError: (code: string | null) => void;
  /** Nothing reaches the device: a frame is frozen over the live picture, which keeps streaming underneath. */
  frozen?: boolean;
  frozenUrl?: string | undefined;
  /** Something was sent to the device. */
  onInput?: () => void;
  /** Set while this screen's actions are repeated on other devices. */
  mirror?: MirrorSource | undefined;
  /** "Same scale": draw no bigger than this. */
  maxScale?: number | undefined;
  /** The scale that would fill this screen's own space. */
  onFit?: (scale: number) => void;
  ref?: Ref<DeviceScreenHandle>;
}

const POINTER_PATH = "M4 3l15 8-6.500 2L9 20z";
const POINTER = (
  <svg viewBox="0 0 24 24" width={24} height={24}>
    <path className="dv-ptr__o" d={POINTER_PATH} />
    <path className="dv-ptr__p" d={POINTER_PATH} />
    <path className="dv-ptr__i" d={POINTER_PATH} />
  </svg>
);

const MAX_SCALE = 1.15;
const MIN_SCALE = 0.06;
const RIPPLE_MS = 500;
const INPUT_TOAST_MS = 3000;

export function DeviceScreen({ api, device, interactive, onBlocked, onPhase, onError, frozen, frozenUrl, onInput, mirror, maxScale, onFit, ref }: DeviceScreenProps) {
  const [kind] = useState(sinkKind);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const keyboardRef = useRef<HTMLTextAreaElement>(null);
  const streamRef = useRef<DeviceStream | null>(null);
  const [video, setVideo] = useState<{ width: number; height: number } | null>(null);
  const [stage, setStage] = useState<{ width: number; height: number } | null>(null);
  const [ripples, setRipples] = useState<Array<{ id: number; x: number; y: number }>>([]);
  const rippleSeq = useRef(0);
  const report = useRef({ onPhase, onError });
  report.current = { onPhase, onError };

  const mirrorRef = useRef(mirror);
  mirrorRef.current = mirror;
  const frozenRef = useRef(!!frozen);
  frozenRef.current = !!frozen;
  const send = (action: DeviceAction) => {
    // Also the bar's nav keys, which come in through the handle.
    if (frozenRef.current) return onBlocked();
    const own = () => {
      streamRef.current?.send({ type: "input", action });
      onInput?.();
    };
    // Not Rotate: the bar sends that to every device itself. Else the mirror sends it here too, in its turn.
    if (action.type === "rotate" || !mirrorRef.current) own();
    else mirrorRef.current.action(action, own);
  };
  // While an agent drives, only a press takes control (the daemon swallows that whole gesture); wheel and typing are
  // ignored.
  const agent = useDeviceAgent(device);

  const showRipple = (point: DevicePoint) => {
    rippleSeq.current += 1;
    const id = rippleSeq.current;
    setRipples((r) => [...r, { id, ...point }]);
    window.setTimeout(() => setRipples((r) => r.filter((x) => x.id !== id)), RIPPLE_MS);
  };

  // With a keyboard, the screen's focus is the hidden box: text that arrives without a key press (an input method,
  // the emoji picker) then lands there and goes to the device, not to whatever text field had the caret. Where
  // focusing it would open an on-screen keyboard, the screen itself takes the focus.
  const focusScreen = () => {
    const onScreenKeys = !!window.matchMedia?.("(pointer: coarse)").matches;
    (onScreenKeys ? overlayRef.current : keyboardRef.current)?.focus({ preventScroll: true });
  };

  const screenTouch = useScreenTouch({
    focus: focusScreen,
    overlayRef,
    mirrorRef,
    interactive,
    agent: !!agent,
    send,
    sendTouch: (phase, at) => {
      streamRef.current?.send({ type: "touch", phase, ...at });
      if (phase === "up") onInput?.();
    },
    onBlocked,
    showRipple,
  });
  useEffect(() => {
    if (frozen) screenTouch.cancel();
  }, [frozen]);

  useImperativeHandle(ref, () => ({
    input: send,
    openKeyboard: () => keyboardRef.current?.focus(),
    ripple: showRipple,
    element: () => overlayRef.current,
    async snapshot() {
      const video = videoRef.current;
      const source = video && video.videoWidth ? video : canvasRef.current;
      const w = source instanceof HTMLVideoElement ? source.videoWidth : (source?.width ?? 0);
      const h = source instanceof HTMLVideoElement ? source.videoHeight : (source?.height ?? 0);
      if (!source || !w || !h) return null;
      // Copied at once: the picture goes on moving while it is encoded.
      const copy = document.createElement("canvas");
      copy.width = w;
      copy.height = h;
      copy.getContext("2d")?.drawImage(source, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolve) => copy.toBlob(resolve, "image/png"));
      return blob ? { blob, size: { w, h } } : null;
    },
    scroll: screenTouch.scroll,
  }));

  useEffect(() => {
    const canvas = canvasRef.current;
    let stream: DeviceStream | null = null;
    const restart = () => stream?.restart();
    const noDecoder = () => report.current.onError("no_decoder");
    let toasted = 0;
    // An error from an earlier stream says nothing about this one.
    report.current.onError(null);
    const sink =
      kind === "mse" && videoRef.current
        ? mseSink(videoRef.current, canvas, restart, noDecoder)
        : webCodecsSink(canvas!, restart, noDecoder);
    stream = createDeviceStream(() => api.openDeviceSocket(device.id), sink, {
      onPhase: (p) => report.current.onPhase(p),
      onError: (c) => report.current.onError(kind === "none" && c === null ? "no_decoder" : c),
      onInputError: (code) => {
        if (Date.now() - toasted < INPUT_TOAST_MS) return;
        toasted = Date.now();
        showToast(code.endsWith("control_ended") ? CONTROL_ENDED : "That didn’t reach the device.");
      },
      onDevice: (d) => useDevicesStore.getState().upsert(d),
      onSize: (width, height) => setVideo((v) => (v?.width === width && v.height === height ? v : { width, height })),
    });
    streamRef.current = stream;
    if (kind === "none") noDecoder();

    // Streaming only while the screen can be seen: the page is showing and the pane has room on screen.
    let onScreen = true;
    const apply = () => {
      const shown = onScreen && !document.hidden;
      if (!shown) screenTouch.cancel();
      stream!.setVisible(shown);
    };
    document.addEventListener("visibilitychange", apply);
    const seen =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(([entry]) => {
            onScreen = !!entry?.isIntersecting;
            apply();
          });
    if (stageRef.current) seen?.observe(stageRef.current);
    apply();
    return () => {
      document.removeEventListener("visibilitychange", apply);
      seen?.disconnect();
      screenTouch.cancel();
      streamRef.current = null;
      stream!.close();
    };
  }, [api, device.id, kind]);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The frame follows the video's shape (it turns with the device); its size is in the device's own units.
  const dp = screenRatio(device);
  const long = Math.max(dp.width, dp.height);
  const ratio = video ? video.width / video.height : dp.width / dp.height;
  const width = ratio <= 1 ? long * ratio : long;
  const height = ratio <= 1 ? long : long / ratio;
  const pad = stage && stage.width < 260 ? 12 : 28;
  const fit =
    stage && stage.width > 0 && stage.height > 0
      ? Math.max(MIN_SCALE, Math.min((stage.width - pad) / width, (stage.height - pad) / height, MAX_SCALE))
      : null;
  const scale = Math.min(fit ?? 0.5, maxScale ?? MAX_SCALE);
  const frameW = Math.round(width * scale);
  const frameH = Math.round(height * scale);

  useEffect(() => {
    if (fit !== null) onFit?.(fit);
  }, [fit]);

  useEffect(() => {
    streamRef.current?.setSize(Math.max(frameW, frameH) * (window.devicePixelRatio || 1));
  }, [frameW, frameH]);

  const onKeyDown = (e: KeyboardEvent) => {
    const action = keyAction({ ...e, key: e.key, code: e.code, isComposing: e.nativeEvent.isComposing });
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (agent) return;
    if (interactive) send(action);
    else onBlocked();
  };

  const onPaste = (e: ClipboardEvent) => {
    const text = e.clipboardData.getData("text/plain");
    e.preventDefault();
    if (text && interactive && !agent) send({ type: "type", text });
  };

  // The phone keyboard types into a hidden box; take what arrives and empty it.
  const onKeyboardInput = (e: FormEvent<HTMLTextAreaElement>) => {
    const box = e.currentTarget;
    if ((e.nativeEvent as InputEvent).isComposing) return;
    if (box.value && interactive && !agent) send({ type: "type", text: box.value });
    box.value = "";
  };

  const tablet = Math.min(width, height) >= 600;
  const radius = (device.platform === "ios" ? (tablet ? 24 : 52) : tablet ? 22 : 38) * scale;

  return (
    <div className="dv-stage" ref={stageRef}>
      <div
        className={`dv-dev${frozenUrl ? " dv-dev--frozen" : interactive ? "" : " dv-dev--stale"}`}
        style={{ width: frameW, height: frameH, ["--rd" as string]: `${radius}px` }}
      >
        <div className="dv-scr">
          {kind === "mse" ? <video ref={videoRef} className="dv-pic" muted playsInline aria-hidden /> : null}
          <canvas ref={canvasRef} className={`dv-pic${kind === "mse" ? " dv-pic--mock" : ""}`} aria-hidden />
          {frozenUrl ? <img className="dv-pic dv-pic--frozen" src={frozenUrl} alt="Frozen frame" /> : null}
        </div>
        <div
          ref={overlayRef}
          className="dv-ov"
          role="application"
          tabIndex={0}
          aria-label={`${device.name} screen${device.screen ? `, ${device.screen}` : ""}`}
          {...screenTouch.handlers}
          onContextMenu={(e) => e.preventDefault()}
          onFocus={(e) => {
            // Not when coming back from the box itself: Shift+Tab must be able to leave.
            if (e.relatedTarget !== keyboardRef.current) focusScreen();
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        >
          {ripples.map((r) => (
            <span key={r.id} className="dv-rip" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%` }} />
          ))}
        </div>
        {agent?.pointer && !frozenUrl ? (
          // Outside the overlay, so the name is not cut off at the screen's edge.
          <span className="dv-ptr" style={{ left: `${agent.pointer.x * 100}%`, top: `${agent.pointer.y * 100}%` }} aria-hidden>
            {POINTER}
            <em>{agent.name}</em>
          </span>
        ) : null}
        <textarea
          ref={keyboardRef}
          className="dv-kbd"
          aria-label={`Type on ${device.name}`}
          tabIndex={-1}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onInput={onKeyboardInput}
          onCompositionEnd={onKeyboardInput}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
      </div>
    </div>
  );
}
