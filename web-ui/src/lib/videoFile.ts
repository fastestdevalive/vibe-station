const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov"]);

/** Whether `path` names a playable video file (by extension, case-insensitive; ignores `?query`/`#hash`). */
export function isVideoPath(path: string): boolean {
  const clean = path.split(/[?#]/)[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || clean.lastIndexOf("/") > dot) return false;
  return VIDEO_EXTENSIONS.has(clean.slice(dot + 1).toLowerCase());
}

/**
 * Where a video's bytes come from, by the same rule `api.getFileBlob` uses: an `absolute` path rides as ONE
 * encoded segment (the daemon's read gate serves it only inside the root or a live artifact); anything else is
 * root-relative with leading slashes dropped and each segment encoded.
 */
export function videoFilePath(path: string, absolute: boolean): string {
  if (absolute) return encodeURIComponent(path);
  return path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
}

export interface VideoLocation {
  /** What the player and the daemon are given. */
  path: string;
  absolute: boolean;
  /** Comment key and kind: the chat link and the file tab of one file must agree. */
  key: string;
  pathKind: "repo" | "artifact";
}

/** Without `.`, `..` and repeated slashes. A leading `..` of a relative path stays. */
function normalizePath(path: string): string {
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else if (!absolute) parts.push(part);
  }
  return (absolute ? "/" : "") + parts.join("/");
}

/** A linked or previewed video path. `root` is where relative paths start; a `submodule` path is under it. */
export function videoLocation(path: string, opts: { root?: string; submodule?: string } = {}): VideoLocation {
  const clean = normalizePath(path);
  const root = opts.root && normalizePath(opts.root).replace(/\/$/, "");
  const underRoot = !!root && clean.startsWith(`${root}/`);
  if (clean.startsWith("/") && !underRoot) return { path: clean, absolute: true, key: clean, pathKind: "artifact" };
  const relative = underRoot ? clean.slice(root.length + 1) : opts.submodule ? normalizePath(`${opts.submodule}/${clean}`) : clean;
  return { path: relative, absolute: false, key: relative, pathKind: "repo" };
}
