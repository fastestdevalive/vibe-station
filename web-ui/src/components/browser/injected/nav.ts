/** Same-document navigation reporting and the listener ↔ app URL mapping. */
import { IS_FRAMED, post, TARGET_ORIGIN } from "./transport";

const MAX_PATH_CHARS = 4096;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function pagePath(): string {
  return `${location.pathname}${location.search}${location.hash}`.slice(0, MAX_PATH_CHARS);
}

/**
 * The URL an agent should see: listener origin swapped for the app's. Reports (`target === null`) keep the
 * listener path without the token segment. Anything else is returned unchanged.
 */
export function toAppUrl(href: string, listenerOrigin: string, target: string | null | undefined): string {
  if (target === undefined) return href;
  const url = new URL(href);
  if (url.origin !== listenerOrigin) return href;
  const rest = `${url.search}${url.hash}`;
  if (target === null) return `${url.pathname.replace(/^\/[^/]*/, "") || "/"}${rest}`;
  return `${new URL(target).origin}${url.pathname}${rest}`;
}

/** The listener URL for a link to the target's own origin (loopback names count as one), else null. */
export function toListenerUrl(href: string, listenerOrigin: string, target: string | null | undefined): string | null {
  if (!target) return null;
  let url: URL;
  let app: URL;
  try {
    url = new URL(href);
    app = new URL(target);
  } catch {
    return null;
  }
  const sameHost = url.hostname === app.hostname || (LOOPBACK_HOSTS.has(url.hostname) && LOOPBACK_HOSTS.has(app.hostname));
  if (url.protocol !== app.protocol || url.port !== app.port || !sameHost || url.origin === listenerOrigin) return null;
  return `${listenerOrigin}${url.pathname}${url.search}${url.hash}`;
}

/** The app URL of a new window the parent should open itself (one on this machine), else null. */
export function popupUrl(href: string, listenerOrigin: string, target: string | null | undefined): string | null {
  try {
    const url = new URL(toAppUrl(href, listenerOrigin, target));
    const web = url.protocol === "http:" || url.protocol === "https:";
    return web && (LOOPBACK_HOSTS.has(url.hostname) || url.hostname === "0.0.0.0") ? url.href : null;
  } catch {
    return null;
  }
}

/** Ask the parent for a tab instead of opening a window; false when this one is not the parent's to open. */
function askForTab(href: string): boolean {
  const url = IS_FRAMED ? popupUrl(href, location.origin, TARGET_ORIGIN) : null;
  if (url) post({ type: "vst:open", url });
  return url !== null;
}

/** `window.open` on this machine goes to the parent: the desktop shell would hand a proxy URL to the system browser. */
export function installPopups(): void {
  const native = window.open;
  window.open = function (this: Window, url?: string | URL, target?: string, features?: string): Window | null {
    const stays = target === "_self" || target === "_top" || target === "_parent";
    if (url && !stays && askForTab(new URL(url, location.href).href)) return null;
    return native.call(window, url, target, features);
  };
}

export const appUrl = (): string => toAppUrl(location.href, location.origin, TARGET_ORIGIN);
export const listenerUrl = (href: string): string | null => toListenerUrl(href, location.origin, TARGET_ORIGIN);

/**
 * A plain left click on an absolute link to the app's own origin stays in the frame; one that would open a window
 * on this machine (`_blank`, ⌘/Ctrl) asks the parent for a tab.
 */
export function onLinkClick(event: MouseEvent): void {
  if (event.defaultPrevented || event.button !== 0 || event.shiftKey || event.altKey) return;
  const anchor = event
    .composedPath()
    .find((t): t is HTMLAnchorElement => t instanceof HTMLAnchorElement && t.hasAttribute("href"));
  if (!anchor || anchor.hasAttribute("download")) return;
  const frameTarget = anchor.getAttribute("target");
  if (event.metaKey || event.ctrlKey || frameTarget === "_blank") {
    if (askForTab(anchor.href)) event.preventDefault();
    return;
  }
  if (frameTarget && frameTarget !== "_self") return;
  const next = listenerUrl(anchor.href);
  if (!next) return;
  event.preventDefault();
  location.assign(next);
}

type Kind = "push" | "replace" | "pop";

/** Report pushState / replaceState / traversal / fragment navigation as `vst:nav`. */
export function installNav(): void {
  let lastHref = location.href;
  // Own copy of the visited entries, to tell a fragment click from Back where the Navigation API is missing.
  const stack = [location.href];
  let index = 0;
  let navigationType: string | null = null;

  const send = (kind: Kind) => {
    lastHref = location.href;
    post({ type: "vst:nav", pathname: location.pathname, path: pagePath(), kind });
  };
  const track = (kind: Kind) => {
    if (kind === "push") {
      stack.splice(index + 1, stack.length, location.href);
      index += 1;
    } else {
      stack[index] = location.href;
    }
    send(kind);
  };
  const traversed = () => {
    if (navigationType === "push") return track("push");
    if (navigationType === "replace") return track("replace");
    if (navigationType !== "traverse") {
      if (stack[index - 1] !== location.href && stack[index + 1] !== location.href) return track("push");
    }
    if (stack[index - 1] === location.href) index -= 1;
    else if (stack[index + 1] === location.href) index += 1;
    else stack[index] = location.href;
    send("pop");
  };

  const navigation = (window as unknown as { navigation?: EventTarget }).navigation;
  navigation?.addEventListener("currententrychange", (e) => {
    navigationType = (e as Event & { navigationType?: string | null }).navigationType ?? null;
  });

  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method];
    history[method] = function (this: History, ...args: Parameters<History["pushState"]>) {
      original.apply(this, args);
      if (method === "pushState") track("push");
      else if (location.href !== lastHref) track("replace");
    };
  }
  window.addEventListener("popstate", () => {
    traversed();
    navigationType = null;
  });
  window.addEventListener("hashchange", () => {
    // A fragment navigation also fires `popstate`, which already reported it.
    if (location.href !== lastHref) traversed();
    navigationType = null;
  });
}
