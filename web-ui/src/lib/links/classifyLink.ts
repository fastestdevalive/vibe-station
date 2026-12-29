import { defaultUrlTransform } from "react-markdown";
import type { EntityKind, FileTarget, LinkTarget } from "./types";
import { parsePathRef } from "./parsePathRef";

/** C0 controls / DEL, literal or percent-encoded (`java%09script:`). */
function hasControlChars(s: string): boolean {
  const ctl = (x: string) => {
    for (let i = 0; i < x.length; i++) {
      const code = x.charCodeAt(i);
      if (code <= 31 || code === 127) return true;
    }
    return false;
  };
  if (ctl(s)) return true;
  try {
    return ctl(decodeURIComponent(s));
  } catch {
    return /%(?:[01][0-9a-fA-F]|7[fF])/.test(s); // undecodable: look for the escapes themselves
  }
}

const bareHost = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, "");

export function isLoopbackHost(host: string): boolean {
  const h = bareHost(host);
  if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0" || h === "::1") return true;
  return h.split(".").length === 4 && parseInt(h, 10) === 127; // 127.0.0.0/8
}

/** Loopback, `.local`, private / link-local / CGNAT IPv4, unique-local / link-local IPv6. */
function isLocalDevHost(host: string): boolean {
  const h = bareHost(host);
  if (isLoopbackHost(h) || h.endsWith(".local")) return true;
  const nums = h.split(".").map((p) => parseInt(p, 10));
  const [a, b] = nums;
  if (nums.length === 4 && a !== undefined && b !== undefined && nums.every((n) => n >= 0 && n <= 255)) {
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return true;
    if ((a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return true;
  }
  // IPv6 unique-local / link-local only: a bare `fd…`/`fc…` hostname (fdroid.org, fcc.gov) is an ordinary site.
  return h.includes(":") && (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80"));
}

const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
/** `C:\x` / `C:/x`, or `name.ext:12`: a path, not a URL scheme. */
const PATH_NOT_SCHEME = /^(?:[a-zA-Z]:[\\/]|[\w.-]+\.[A-Za-z0-9]+:\d+)/;
const SAFE_SCHEMES = new Set(["http", "https", "mailto", "tel", "vst", "file"]);

export function isSafeHref(url: string): boolean {
  if (!url) return false;
  const t = url.trim();
  if (hasControlChars(t)) return false;
  if (t.startsWith("#") || t.startsWith("//") || PATH_NOT_SCHEME.test(t)) return true;
  const scheme = SCHEME.exec(t)?.[1];
  return !scheme || SAFE_SCHEMES.has(scheme.toLowerCase());
}

export function linkUrlTransform(url: string, key: string): string | null {
  if (key === "href") return isSafeHref(url) ? url : null;
  return defaultUrlTransform(url);
}

/** `<scope>-a|t-<8 hex>` (see `vst-git/src/session_id.rs`). */
export const SESSION_ID_REGEX = /^[\w.-]+-[at]-[0-9a-f]{8}$/;
/** `<prefix>-<n>`; can match ordinary words (`utf-8`), which is why a link only shows for ids in the server store. */
export const WORKTREE_ID_REGEX = /^[A-Za-z][\w-]*-\d+$/;
/** `vst://open?worktree=` is routed into `/worktree/<id>/...`: any id-safe token (prefixes may start with a digit), never a path. */
const OPEN_WORKTREE_PARAM_REGEX = /^[\w-]+$/;

/** Same rule as the daemon's `is_safe_project_id`. */
const isProjectId = (id: string) => id !== "" && id !== "." && id !== ".." && !/[\\/]/.test(id);

const blocked = (reason: string): LinkTarget => ({ kind: "blocked", reason });

/** `vst://open|session|worktree|project|commit|ref?...`; every parameter is validated, anything else is blocked. */
function classifyVst(raw: string): LinkTarget {
  const m = /^vst:\/\/(open|session|worktree|project|commit|ref)\?(.*)$/.exec(raw);
  if (!m) return blocked("unsupported vst action");
  const params = new URLSearchParams(m[2]);
  const get = (k: string) => params.get(k) ?? "";
  const int = (k: string) => {
    const n = parseInt(get(k), 10);
    return isNaN(n) ? undefined : n;
  };
  switch (m[1]) {
    case "session":
      return SESSION_ID_REGEX.test(get("id")) ? { kind: "session", id: get("id") } : blocked("invalid session id");
    case "worktree":
      return WORKTREE_ID_REGEX.test(get("id")) ? { kind: "worktree", id: get("id") } : blocked("invalid worktree id");
    case "project":
      return isProjectId(get("id")) ? { kind: "project", id: get("id") } : blocked("invalid project id");
    case "commit":
      return /^[0-9a-f]{7,40}$/.test(get("sha")) ? { kind: "commit", sha: get("sha") } : blocked("invalid commit sha");
    case "ref":
      return /^\d{1,6}$/.test(get("n")) ? { kind: "forge-ref", number: parseInt(get("n"), 10) } : blocked("invalid ref number");
  }
  const path = get("path");
  if (!path) return blocked("missing path in vst://open");
  const line = int("line");
  const col = int("col");
  // `end` is digits-only; anything else, or end <= line, is ignored.
  const end = /^\d+$/.test(get("end")) ? parseInt(get("end"), 10) : undefined;
  return {
    kind: "file",
    path,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
    ...(line !== undefined && end !== undefined && end > line ? { endLine: end } : {}),
    ...(OPEN_WORKTREE_PARAM_REGEX.test(get("worktree")) ? { worktreeId: get("worktree") } : {}),
  };
}

function classifyUrl(scheme: string, raw: string): LinkTarget {
  if (scheme === "vst") return classifyVst(raw);
  if (scheme === "mailto" || scheme === "tel") return { kind: "system-scheme", url: raw };
  if (scheme !== "file" && scheme !== "http" && scheme !== "https") return blocked(`unsupported scheme ${scheme}`);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return blocked(`invalid ${scheme} url`);
  }
  if (scheme === "file") {
    // file:///path or file://localhost/path
    if (u.hostname !== "" && u.hostname !== "localhost") return blocked("remote file url");
    try {
      return { kind: "file", path: decodeURIComponent(u.pathname) };
    } catch {
      return { kind: "file", path: u.pathname };
    }
  }
  if (u.hostname === "0.0.0.0") u.hostname = "localhost";
  return { kind: isLocalDevHost(u.hostname) ? "local-dev-url" : "external", url: u.href };
}

export function classifyLink(href: string | undefined): LinkTarget {
  const raw = href?.trim();
  if (!raw || hasControlChars(raw)) return blocked("empty or control chars");

  if (raw.startsWith("#")) {
    try {
      return { kind: "anchor", id: decodeURIComponent(raw.slice(1)) };
    } catch {
      return { kind: "anchor", id: raw.slice(1) };
    }
  }
  // Protocol-relative: //example.com/x -> external https
  if (raw.startsWith("//")) {
    try {
      return { kind: "external", url: new URL("https:" + raw).href };
    } catch {
      return blocked("invalid protocol-relative url");
    }
  }
  const asFile = (): LinkTarget | null => {
    const parsed = parsePathRef(raw);
    return parsed ? { kind: "file", ...parsed } : null;
  };
  // Bare `localhost:PORT` / `127.0.0.1:PORT` / `0.0.0.0:PORT`: checked before the `name.ext:12` path rule, which would
  // otherwise read `127.0.0.1:3000` as file `127.0.0.1` line 3000.
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d{1,5})(?:\/.*)?$/i.test(raw)) return classifyUrl("http", "http://" + raw);
  if (PATH_NOT_SCHEME.test(raw)) {
    const file = asFile();
    if (file) return file;
  }
  const scheme = SCHEME.exec(raw)?.[1];
  if (scheme) return classifyUrl(scheme.toLowerCase(), raw);
  return asFile() ?? blocked("unrecognized path");
}

/** The one `vst://open?...` serialiser for a file target; `classifyLink` parses it back. */
export function fileTargetHref(target: Pick<FileTarget, "path" | "line" | "col" | "endLine" | "worktreeId">): string {
  const query = new URLSearchParams();
  query.set("path", target.path);
  if (target.line !== undefined) query.set("line", String(target.line));
  if (target.col !== undefined) query.set("col", String(target.col));
  if (target.endLine !== undefined) query.set("end", String(target.endLine));
  if (target.worktreeId) query.set("worktree", target.worktreeId);
  return `vst://open?${query.toString()}`;
}

/** The one `vst://session|worktree|project?id=` serialiser; `classifyLink` parses it back. */
export function entityHref(kind: EntityKind, id: string): string {
  return `vst://${kind}?id=${encodeURIComponent(id)}`;
}
