/**
 * Injected globals (read once, before any page script can change them) and the only two ways a message
 * leaves or enters the bridge: `postMessage` with the listed parent origins, or the native WebView bridge.
 */
type Injected = {
  __VST_DOC_ID__?: unknown;
  __VST_PARENT_ORIGINS__?: unknown;
  __VST_TARGET_ORIGIN__?: unknown;
};

const injected = window as unknown as Injected;

function readDocId(): string | null {
  if (typeof injected.__VST_DOC_ID__ === "string" && injected.__VST_DOC_ID__) return injected.__VST_DOC_ID__;
  const content = document.querySelector('meta[name="vst-doc-id"]')?.getAttribute("content");
  return content || null;
}

export const DOC_ID = readDocId();

/** Dev targets: the app's real origin. Reports: `null`. Absent (native / tests): `undefined`. */
export const TARGET_ORIGIN: string | null | undefined =
  typeof injected.__VST_TARGET_ORIGIN__ === "string"
    ? injected.__VST_TARGET_ORIGIN__
    : injected.__VST_TARGET_ORIGIN__ === null
      ? null
      : undefined;

const PARENT_ORIGINS: string[] = Array.isArray(injected.__VST_PARENT_ORIGINS__)
  ? injected.__VST_PARENT_ORIGINS__.filter((o): o is string => typeof o === "string" && o !== "" && o !== "*")
  : [];

const PARENT_WIN = window.parent;
export const IS_FRAMED = !!PARENT_WIN && PARENT_WIN !== window;

function initialReplyOrigins(): { allowed: string[]; reply: string[] } {
  const ancestors = (window.location as unknown as { ancestorOrigins?: ArrayLike<string> }).ancestorOrigins;
  const actual = ancestors && ancestors.length > 0 ? ancestors[0] : undefined;
  // The browser names the framing origin: only that one, and only when listed. Otherwise stay silent.
  if (actual !== undefined) {
    const list = PARENT_ORIGINS.includes(actual) ? [actual] : [];
    return { allowed: list, reply: list };
  }
  // No `ancestorOrigins`: post to every listed origin; the browser delivers only the matching one.
  return { allowed: PARENT_ORIGINS, reply: PARENT_ORIGINS };
}

const origins = initialReplyOrigins();
let replyOrigins = origins.reply;

/** Whether a `message` event may drive the bridge. A valid framed message also pins the reply origin. */
export function acceptMessage(event: MessageEvent): boolean {
  if (!IS_FRAMED) return event.source === window;
  if (event.source !== PARENT_WIN || !origins.allowed.includes(event.origin)) return false;
  replyOrigins = [event.origin];
  return true;
}

export function post(msg: Record<string, unknown>): void {
  if (!DOC_ID) return;
  const payload = { ...msg, docId: DOC_ID };
  if (IS_FRAMED) {
    for (const origin of replyOrigins) {
      try {
        PARENT_WIN.postMessage(payload, origin);
      } catch {
        /* detached frame, or an origin this engine cannot parse */
      }
    }
    return;
  }
  const wk = (
    window as unknown as {
      webkit?: { messageHandlers?: { vstBridge?: { postMessage?: (message: unknown) => void } } };
    }
  ).webkit?.messageHandlers?.vstBridge;
  if (wk && typeof wk.postMessage === "function") {
    try {
      wk.postMessage(payload);
      return;
    } catch {
      /* try VstBridge */
    }
  }
  const vb = (window as unknown as { VstBridge?: { postMessage?: (message: string) => void } }).VstBridge;
  if (vb && typeof vb.postMessage === "function") {
    try {
      vb.postMessage(JSON.stringify(payload));
    } catch {
      /* native bridge gone */
    }
  }
}
