/**
 * Browser tool history (per context): pure reducer, address-bar URL parsing and the `sessionStorage` mirror.
 * Entries hold app URLs only (never listener URLs or tokens).
 */

export interface NavEntry {
  url: string;
  /**
   * Same document as the entry before it (the page's own `pushState`): Back/Forward between the two use the
   * page's history. Never persisted.
   */
  inFrame?: boolean;
}

export interface BrowserNav {
  entries: NavEntry[];
  index: number;
  /** Bumped whenever the parent must (re)load the current entry into a fresh frame. */
  load: number;
  /** Listener path the frame last reported. */
  path?: string;
  /** Raised by every `openEntry` (never by Reload or history steps). Never persisted. */
  opened?: number;
  /** Raised when the page is asked for again without loading it. Never persisted. */
  revisited?: number;
}

export const EMPTY_NAV: BrowserNav = { entries: [], index: -1, load: 0 };
export const MAX_NAV_ENTRIES = 50;
const STORAGE_KEY = "vst:browserNav";

const LOOPBACK_NO_SCHEME = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#].*)?$/i;

/** Parse what the user typed: http(s) only; loopback hosts may omit the scheme. */
export function normalizeInputUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme =
    !LOOPBACK_NO_SCHEME.test(trimmed) && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.hostname === "0.0.0.0") u.hostname = "localhost";
    return u;
  } catch {
    return null;
  }
}

/**
 * A fresh frame has none of the old one's history, so no entry may use it: `history.back()` there could
 * navigate the app itself.
 */
export function freshFrame(s: BrowserNav): BrowserNav {
  if (!s.entries.some((e) => e.inFrame)) return s;
  return { ...s, entries: s.entries.map((e) => ({ url: e.url })) };
}

function forLoad(s: BrowserNav): BrowserNav {
  return { ...freshFrame(s), load: s.load + 1 };
}

function append(s: BrowserNav, entry: NavEntry): BrowserNav {
  const entries = [...s.entries.slice(0, s.index + 1), entry].slice(-MAX_NAV_ENTRIES);
  return { ...s, entries, index: entries.length - 1 };
}

export function openEntry(s: BrowserNav, url: string): BrowserNav {
  return forLoad({ ...append(s, { url }), opened: (s.opened ?? 0) + 1 });
}

export const reloadNav = forLoad;

export const revisitNav = (s: BrowserNav): BrowserNav => ({ ...s, revisited: (s.revisited ?? 0) + 1 });

/** The history of a tab first shown in this window, at its saved address. */
export const seedNav = (url: string): BrowserNav => ({ entries: [{ url }], index: 0, load: 1 });

export const currentUrl = (s: BrowserNav | undefined): string | undefined => s?.entries[s.index]?.url;

/** What a page tab is called: `host:port`, or "Browser" while blank. */
export function browserTitle(url: string | undefined): string {
  try {
    return (url && new URL(url).host) || "Browser";
  } catch {
    return "Browser";
  }
}

/** Back (-1) / Forward (+1). `viaFrame`: ask the page to move through its own history. */
export function stepNav(s: BrowserNav, delta: 1 | -1): { nav: BrowserNav; viaFrame: boolean } | null {
  const index = s.index + delta;
  if (index < 0 || index >= s.entries.length) return null;
  const viaFrame = Boolean(s.entries[delta < 0 ? s.index : index]?.inFrame);
  const moved = { ...s, index };
  return { nav: viaFrame ? moved : forLoad(moved), viaFrame };
}

const replaceCurrent = (s: BrowserNav, url: string): BrowserNav =>
  s.entries[s.index]?.url === url ? s : { ...s, entries: s.entries.map((e, i) => (i === s.index ? { ...e, url } : e)) };

const neighbor = (s: BrowserNav, url: string): number | undefined =>
  [s.index - 1, s.index + 1].find((i) => s.entries[i]?.url === url);

/** A load that failed or was stopped: the history goes back to the page still in the frame. */
export function rollbackNav(s: BrowserNav, loadedUrl: string): BrowserNav {
  const current = s.entries[s.index];
  if (!current || current.url === loadedUrl) return s;
  // A newly opened address is dropped; a Back/Forward step is undone.
  if (s.index === s.entries.length - 1 && s.entries[s.index - 1]?.url === loadedUrl) {
    return { ...s, entries: s.entries.slice(0, -1), index: s.index - 1 };
  }
  const found = neighbor(s, loadedUrl);
  return found != null ? { ...s, index: found } : replaceCurrent(s, loadedUrl);
}

export type BootKind = "push" | "replace" | "pop" | "reload";

/**
 * Apply a new document (`vst:boot`). The parent loads these entries itself on Back/Forward, and the previous
 * document's history is gone, so no entry stays `inFrame`.
 */
export function bootNav(s: BrowserNav, url: string, kind: BootKind): BrowserNav {
  const current = s.entries[s.index];
  if (!current) return s;
  const fresh = freshFrame(s);
  if (kind === "push") return current.url === url ? fresh : append(fresh, { url });
  if (kind === "pop" && current.url !== url) {
    const found = neighbor(fresh, url);
    if (found != null) return { ...fresh, index: found };
  }
  return replaceCurrent(fresh, url);
}

/** Apply the page's own navigation within one document (`vst:nav`). */
export function frameNav(s: BrowserNav, kind: "push" | "replace" | "pop", url: string): BrowserNav {
  const current = s.entries[s.index];
  if (!current) return s;
  if (kind === "replace") return replaceCurrent(s, url);
  if (kind === "push") return append(s, { url, inFrame: true });
  if (current.url === url) return s;
  const found = neighbor(s, url) ?? s.entries.findIndex((e) => e.url === url);
  return found >= 0 ? { ...s, index: found } : replaceCurrent(s, url);
}

export function loadBrowserNavs(): Record<string, BrowserNav> {
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "{}");
    const out: Record<string, BrowserNav> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const v = value as { entries?: unknown; index?: unknown };
      if (!Array.isArray(v?.entries) || typeof v.index !== "number") continue;
      const entries = v.entries
        .filter((e): e is NavEntry => typeof (e as NavEntry)?.url === "string")
        .map((e) => ({ url: e.url }));
      if (!entries.length) continue;
      out[key] = { entries, index: Math.min(Math.max(0, v.index), entries.length - 1), load: 0 };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveBrowserNavs(navs: Record<string, BrowserNav>): void {
  try {
    const out = Object.fromEntries(
      Object.entries(navs).map(([k, n]) => [k, { entries: n.entries.map((e) => ({ url: e.url })), index: n.index }]),
    );
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(out));
  } catch {
    /* storage unavailable or full: the history just isn't restored */
  }
}
