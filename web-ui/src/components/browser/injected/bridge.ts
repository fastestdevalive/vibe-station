/**
 * Injected page bridge (bundled to `rust/vst-browser/assets/bridge.js` by `build:bridge`).
 *
 * The daemon puts it first in `<head>` of the listener-origin HTML page, so `document.body` may not exist
 * yet. It never wraps the page's own DOM. Messages are dual-transport:
 * `window.parent.postMessage` inside the iframe, or the native `webkit.messageHandlers.vstBridge` /
 * `VstBridge` bridge in a top-level mobile WebView (`window.__vstReceive` is the inbound seam there).
 */
import { executeCommand } from "./commands";
import { installConsoleHooks } from "./console";
import { installNav, installPopups, onLinkClick, pagePath } from "./nav";
import { handlePageRequest, onCommentKey } from "./page";
import { onSelectionChange, scheduleRectUpdate } from "./selection";
import { acceptMessage, DOC_ID, post } from "./transport";

// ── Host → page ──────────────────────────────────────────────────────────────

/** Messages that arrived before the DOM was ready. */
let queued: Record<string, unknown>[] | null = [];

function handleHostMessageValue(raw: unknown): void {
  let msg = raw;
  if (typeof raw === "string") {
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
  const m = msg as Record<string, unknown>;
  if (typeof m.docId !== "string" || m.docId !== DOC_ID) return;
  // Liveness is answered at once, also before the DOM is ready.
  if (m.type === "vst:ping") post({ type: "vst:alive" });
  else if (queued) queued.push(m);
  else dispatch(m);
}

function dispatch(m: Record<string, unknown>): void {
  if (m.type === "vst:page") {
    const requestId = typeof m.requestId === "string" ? m.requestId : "";
    if (!requestId) return;
    void handlePageRequest(m).then(
      (data) => post({ type: "vst:page-result", requestId, ok: true, data }),
      () => post({ type: "vst:page-result", requestId, ok: false }),
    );
  } else if (m.type === "vst:history") {
    if (m.dir === "back") history.back();
    else if (m.dir === "forward") history.forward();
  } else if (m.type === "vst:cmd") {
    const requestId = typeof m.requestId === "string" ? m.requestId : "";
    if (!requestId) return;
    const args =
      m.args && typeof m.args === "object" && !Array.isArray(m.args) ? (m.args as Record<string, unknown>) : undefined;
    void executeCommand(m.command, args)
      .then((data) => post({ type: "vst:cmd-result", requestId, ok: true, data }))
      .catch((err) =>
        post({ type: "vst:cmd-result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
  }
}

// ── Scroll ───────────────────────────────────────────────────────────────────

const SCROLL_KEY = "vst:scroll";
let scrollSaveTimer: number | null = null;

function saveScrollNow(): void {
  try {
    const saved = { path: window.location.pathname, y: Math.round(window.scrollY) };
    window.sessionStorage.setItem(SCROLL_KEY, JSON.stringify(saved));
  } catch {
    /* storage blocked */
  }
}

function scheduleScrollSave(): void {
  if (scrollSaveTimer != null) return;
  scrollSaveTimer = window.setTimeout(() => {
    scrollSaveTimer = null;
    saveScrollNow();
  }, 100);
}

/**
 * Keep the position across a reload of the same page: the browser's own, or the parent loading this path again
 * (the frame sends no referrer then; a link inside the page does). Traversals are the browser's to restore.
 */
function restoreScroll(kind: BootKind): void {
  try {
    const raw = window.sessionStorage.getItem(SCROLL_KEY);
    if (raw == null) return;
    window.sessionStorage.removeItem(SCROLL_KEY);
    const saved = JSON.parse(raw) as { path?: unknown; y?: unknown };
    const parentLoad = kind !== "pop" && !document.referrer.startsWith(`${window.location.origin}/`);
    if (saved.path !== window.location.pathname || !(kind === "reload" || parentLoad)) return;
    const y = typeof saved.y === "number" ? saved.y : 0;
    if (y > 0) window.requestAnimationFrame(() => window.scrollTo(0, y));
  } catch {
    /* storage blocked */
  }
}

type BootKind = "push" | "replace" | "pop" | "reload";

/** How this document was reached. */
function bootKind(): BootKind {
  const activation = (window as unknown as { navigation?: { activation?: { navigationType?: string } | null } })
    .navigation?.activation?.navigationType;
  if (activation === "push" || activation === "replace" || activation === "reload") return activation;
  if (activation === "traverse") return "pop";
  const entry = window.performance?.getEntriesByType?.("navigation")[0] as { type?: string } | undefined;
  if (entry?.type === "reload") return "reload";
  return entry?.type === "back_forward" ? "pop" : "push";
}

const postFocus = (): void => post({ type: "vst:focus" });

// ── Boot ─────────────────────────────────────────────────────────────────────

const initialKind = bootKind();

/** Runs as soon as the script does: nothing here may need `document.body`. */
function boot(): void {
  installConsoleHooks();
  installNav();
  installPopups();
  window.addEventListener("focus", postFocus);
  window.addEventListener("pointerdown", postFocus, true);
  window.addEventListener("keydown", onCommentKey, true);
  window.addEventListener("message", (event) => {
    if (acceptMessage(event)) handleHostMessageValue(event.data);
  });
  (window as unknown as { __vstReceive?: (message: unknown) => void }).__vstReceive = handleHostMessageValue;
  post({ type: "vst:boot", pathname: window.location.pathname, path: pagePath(), kind: initialKind });
}

function init(): void {
  if (!document.body) return;
  restoreScroll(initialKind);
  document.addEventListener("selectionchange", onSelectionChange);
  // Bubble phase on `window`: the app's own handlers run first and can `preventDefault`.
  window.addEventListener("click", onLinkClick);
  window.addEventListener("scroll", scheduleRectUpdate, { passive: true, capture: true });
  window.addEventListener("resize", scheduleRectUpdate);
  window.addEventListener("scroll", scheduleScrollSave, { passive: true });
  window.addEventListener("pagehide", saveScrollNow);
  window.addEventListener("beforeunload", saveScrollNow);
  post({ type: "vst:ready", pathname: window.location.pathname, path: pagePath() });
  const early = queued ?? [];
  queued = null;
  early.forEach(dispatch);
}

// Start once per window: a page that inserts a fetched copy of itself runs this script again. The marker is also
// what the Rust browser tests and embedding hosts look for.
const marked = window as unknown as { __VST_BRIDGE__?: unknown };
if (!marked.__VST_BRIDGE__) {
  marked.__VST_BRIDGE__ = { version: 5, docId: DOC_ID };
  if (DOC_ID) {
    boot();
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
    else init();
  }
}
