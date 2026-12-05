/**
 * Classify a markdown image `src` for the chat. Pure: the server's read gates (not this
 * function) decide whether a local path may be read.
 */
export type ChatImageSrc =
  | { kind: "remote"; url: string }
  | { kind: "local"; path: string; absolute: boolean }
  | { kind: "unsupported" };

const UNSUPPORTED: ChatImageSrc = { kind: "unsupported" };
/** `scheme:` prefix (>= 2 chars, so a Windows `C:\` drive letter is not mistaken for a scheme). */
const SCHEME = /^([a-z][a-z0-9+.-]+):/i;
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;

function decodeSegments(path: string): string {
  return path
    .split("/")
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join("/");
}

export function classifyChatSrc(src: string | undefined | null): ChatImageSrc {
  const raw = (src ?? "").trim();
  if (!raw || WINDOWS_DRIVE.test(raw)) return UNSUPPORTED;
  if (/^data:image\//i.test(raw)) return { kind: "remote", url: raw };
  if (raw.startsWith("//")) return { kind: "remote", url: raw };
  const scheme = SCHEME.exec(raw)?.[1]?.toLowerCase();
  if (scheme === "http" || scheme === "https") return { kind: "remote", url: raw };
  if (scheme) return UNSUPPORTED;
  const bare = raw.split(/[?#]/)[0] ?? "";
  if (!bare) return UNSUPPORTED;
  const path = decodeSegments(bare);
  return { kind: "local", path, absolute: path.startsWith("/") };
}
