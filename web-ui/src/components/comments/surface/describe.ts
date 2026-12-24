import type { Anchor, CommentTarget, RegionTarget, TextTarget } from "@/api/types";
import { surfaceName } from "../data/surfaceKinds";
import { showInvisibles } from "../visibleText";
import type { TargetLabel } from "./types";

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const firstLine = (s: string) => s.split("\n", 1)[0] ?? "";

/** `0:12.4`. */
export function formatTime(ms: number): string {
  const tenths = Math.round(ms / 100);
  const m = Math.floor(tenths / 600);
  const s = (tenths % 600) / 10;
  return `${m}:${s < 10 ? "0" : ""}${s.toFixed(1)}`;
}

function describeText(t: TextTarget): TargetLabel {
  const place = `${surfaceName({ target: t, key: t.path }) ?? basename(t.path)}${t.lines ? `:${t.lines.start}` : ""}`;
  if (t.lines && (t.surface === "file" || t.surface === "diff" || t.surface === "html-source")) {
    const { start, end } = t.lines;
    return { name: start === end ? `Line ${start}` : `Lines ${start}–${end}`, place };
  }
  return { name: "Text", detail: showInvisibles(firstLine(t.quote)), place };
}

const WHOLE = { page: "Page", video: "Frame", device: "Screen" } as const;

function describeRegion(t: RegionTarget, inPlace: boolean): TargetLabel {
  const el = t.element;
  const named = surfaceName({ target: t, key: t.key });
  const place = el?.file
    ? `${basename(el.file)}${el.line != null ? `:${el.line}` : ""}`
    : t.timeMs != null
      ? [!inPlace && t.pathKind ? (named ?? basename(t.key)) : "", formatTime(t.timeMs)].filter(Boolean).join(" · ")
      : (named ?? t.key.replace(/^[a-z]+:\/\//i, ""));
  if (el) return el.role ? { name: el.role, detail: el.name, place } : { name: el.name, place };
  if (t.quote) return { name: "Text", detail: showInvisibles(firstLine(t.quote)), place };
  const name = !t.region ? WHOLE[t.kind] : t.region.w ? "Region" : "Point";
  return { name, place };
}

/** Where a thread is now: `target` is as created, `key` follows a renamed file and `anchor.lines` moved text. */
export function currentTarget({ target, key, anchor }: { target: CommentTarget; key: string; anchor?: Anchor }): CommentTarget {
  if (target.kind === "text") return { ...target, path: key, ...(anchor?.lines ? { lines: anchor.lines } : {}) };
  return target.kind === "unknown" ? target : { ...target, key };
}

/** `inPlace`: shown where the file is already named (its own list or box), so a video's time stands alone. */
export function describeTarget(target: CommentTarget, inPlace = false): TargetLabel {
  if (target.kind === "text") return describeText(target);
  if (target.kind === "unknown") return { name: "Comment" };
  return describeRegion(target, inPlace);
}
