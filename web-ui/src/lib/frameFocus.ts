/**
 * Which framed page the user is in. A click inside a cross-origin frame never reaches the parent: coming from the
 * parent it blurs the window; coming from another page frame nothing fires, so the page says so (`vst:focus`).
 */
export type FrameFocusVia = "blur" | "message";
const FOCUS_HINT_MS = 250;

function activePageFrame(): HTMLIFrameElement | null {
  const el = document.activeElement;
  return el instanceof HTMLIFrameElement && el.hasAttribute("data-page-frame") ? el : null;
}

/**
 * Once a script has focused an iframe element, Chromium and WebKit keep `document.activeElement` on it while the
 * user clicks in another frame, so that page would be ignored. A user's own click or Tab into a frame fires no
 * `focusin` here, so this only sees script focus (a dialog or menu restoring it) and moves it to the frame's host.
 */
export function installFrameFocusGuard(): () => void {
  const onFocusIn = (event: FocusEvent) => {
    const el = event.target;
    if (!(el instanceof HTMLIFrameElement) || !el.hasAttribute("data-page-frame")) return;
    el.closest<HTMLElement>("[data-page-frame-host]")?.focus({ preventScroll: true });
  };
  document.addEventListener("focusin", onFocusIn);
  return () => document.removeEventListener("focusin", onFocusIn);
}

/** `via: "message"` can repeat for the frame that already has focus (every press inside it). */
export function onPageFrameFocus(cb: (frame: HTMLIFrameElement, via: FrameFocusVia) => void): () => void {
  let last: HTMLIFrameElement | null = null;
  let lastAt = 0;
  const report = (frame: HTMLIFrameElement, via: FrameFocusVia) => {
    last = frame;
    lastAt = Date.now();
    cb(frame, via);
  };
  const onBlur = () => {
    const frame = activePageFrame();
    if (frame) report(frame, "blur");
  };
  // The message is only a hint from the page: it counts only if that frame really holds the focus.
  const onMessage = (event: MessageEvent) => {
    if ((event.data as { type?: unknown } | null)?.type !== "vst:focus") return;
    const frame = activePageFrame();
    if (!frame || event.source !== frame.contentWindow) return;
    // A page can post hints in a loop, and each one reaches the daemon.
    if (frame === last && Date.now() - lastAt < FOCUS_HINT_MS) return;
    report(frame, "message");
  };
  window.addEventListener("blur", onBlur);
  window.addEventListener("message", onMessage);
  return () => {
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("message", onMessage);
  };
}
