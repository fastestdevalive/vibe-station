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
