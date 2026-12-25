/** Validation of what a framed page sends to the host (everything here is untrusted). */
import type { BrowserCommandKind, BrowserCommandResult } from "@/api/types";

const MAX_PATH_CHARS = 4096;
const MAX_PNG_BASE64_CHARS = 7_000_000;
const COMMAND_TYPES = new Set([
  "reload",
  "back",
  "forward",
  "url",
  "snapshot",
  "screenshot",
  "console",
  "click",
  "fill",
  "press",
  "scroll",
  "wait",
  "eval",
]);

export interface FrameLocation {
  pathname: string;
  /** `pathname + search + hash` on the listener. */
  path: string;
}

/** A frame-supplied location. The parent always supplies the origin. */
export function parseLocation(m: Record<string, unknown>): FrameLocation | null {
  const clean = (raw: unknown): URL | null => {
    if (typeof raw !== "string" || raw.length > MAX_PATH_CHARS || !raw.startsWith("/") || raw.startsWith("//")) {
      return null;
    }
    try {
      const u = new URL(raw, "http://frame.invalid");
      return u.host === "frame.invalid" ? u : null;
    } catch {
      return null;
    }
  };
  const full = clean(m.path);
  const pathname = clean(m.pathname)?.pathname ?? full?.pathname;
  if (!pathname) return null;
  return { pathname, path: full ? `${full.pathname}${full.search}${full.hash}` : pathname };
}

export function normalizeCommand(raw: unknown, args?: Record<string, unknown>): BrowserCommandKind | null {
  let obj: Record<string, unknown>;
  if (typeof raw === "string") obj = { ...(args ?? {}), type: raw };
  else if (raw && typeof raw === "object" && !Array.isArray(raw)) obj = raw as Record<string, unknown>;
  else return null;
  if (typeof obj.type !== "string" || !COMMAND_TYPES.has(obj.type)) return null;
  return obj as unknown as BrowserCommandKind;
}

/** The one check for a page's picture: bare base64, a `data:` prefix allowed. */
export function parsePng(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_PNG_BASE64_CHARS) return null;
  const base64 = raw.replace(/^data:image\/png;base64,/, "");
  return /^[A-Za-z0-9+/]+=*$/.test(base64) ? base64 : null;
}

/** `screenshotPath` is deliberately not read: only the daemon chooses where a screenshot is. */
export function parseCommandData(raw: unknown): { data: BrowserCommandResult; png: string | null } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: BrowserCommandResult = {};
  if (typeof r.url === "string") out.url = r.url;
  if (typeof r.snapshot === "string") out.snapshot = r.snapshot;
  if (typeof r.value === "string") out.value = r.value;
  if (Array.isArray(r.logs)) {
    const logs: NonNullable<BrowserCommandResult["logs"]> = [];
    for (const entry of r.logs.slice(0, 1000)) {
      if (!entry || typeof entry !== "object") continue;
      const { seq, level, text } = entry as Record<string, unknown>;
      if (typeof seq !== "number" || !Number.isFinite(seq)) continue;
      if (typeof level !== "string" || typeof text !== "string") continue;
      logs.push({ seq, level: level.slice(0, 32), text: text.slice(0, 4000) });
    }
    out.logs = logs;
  }
  return { data: out, png: parsePng(r.pngBase64) };
}
