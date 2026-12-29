import { isVideoPath } from "@/lib/videoFile";
import type { FileTarget, LinkTarget } from "./types";

/** What a link chip looks like: one icon + hue per kind (see `components/links/LinkChip`). */
export type ChipKind = "file" | "folder" | "video" | "artifact" | "commit" | "worktree" | "session" | "project" | "pr" | "web" | "email" | "phone";

/** Hue token group per kind (`--link-*`); `session` and `project` have none (own icon, no tint). */
export function chipHueGroup(kind: ChipKind): "file" | "folder" | "media" | "artifact" | "git" | "ext" | null {
  switch (kind) {
    case "file": return "file";
    case "folder": return "folder";
    case "video": return "media";
    case "artifact": return "artifact";
    case "commit":
    case "worktree": return "git";
    case "pr":
    case "web":
    case "email":
    case "phone": return "ext";
    case "session":
    case "project": return null;
  }
}

/** Kinds that leave the app: they carry the small ↗. */
export function isExternalChip(kind: ChipKind): boolean {
  return kind === "pr" || kind === "web";
}

/**
 * Kind of a file path. Folder = trailing slash only. Artifact only when cheaply known: an absolute path outside
 * the session cwd (chat), or `inRepo === false` (artifact row). Anything else is a plain file.
 */
export function fileChipKind(path: string, opts: { cwd?: string; inRepo?: boolean } = {}): ChipKind {
  if (path.endsWith("/")) return "folder";
  if (isVideoPath(path)) return "video";
  if (opts.inRepo === false) return "artifact";
  if (opts.inRepo === undefined && path.startsWith("/") && opts.cwd) {
    const cwd = opts.cwd.replace(/\/+$/, "");
    if (path !== cwd && !path.startsWith(`${cwd}/`)) return "artifact";
  }
  return "file";
}

/** Chip kind of a classified link target; null = not a chip (anchor, blocked, unknown system scheme). */
export function chipKindForTarget(target: LinkTarget, opts: { cwd?: string } = {}): ChipKind | null {
  switch (target.kind) {
    case "file": return fileChipKind(target.path, opts);
    case "session": return "session";
    case "worktree": return "worktree";
    case "project": return "project";
    case "commit": return "commit";
    case "forge-ref": return "pr";
    case "external":
    case "local-dev-url": return "web";
    case "system-scheme":
      if (/^mailto:/i.test(target.url)) return "email";
      if (/^tel:/i.test(target.url)) return "phone";
      return null;
    default: return null;
  }
}

/** `:31`, `:31-48`, `:31-48:5` for the hover title / muted suffix. */
export function lineRangeText(t: Pick<FileTarget, "line" | "endLine" | "col">): string {
  if (t.line === undefined) return "";
  return `:${t.line}${t.endLine !== undefined ? `-${t.endLine}` : ""}${t.col !== undefined ? `:${t.col}` : ""}`;
}

/** Split a trailing `:31` / `:31-48` / `:31-48:5` off a plain-text label (text is preserved verbatim by the pair). */
export function splitLabelRange(text: string): { name: string; range: string } {
  const m = /^(.*?)(:\d+(?:[-–]\d+)?(?::\d+)?)$/.exec(text);
  return m && m[1] ? { name: m[1], range: m[2]! } : { name: text, range: "" };
}
