/**
 * The static HTML preview cannot load files (its CSP allows `data:` only), so a report's own images are
 * read through the file route and written into the HTML as `data:` URIs before it is sanitized.
 */

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
};

/** Total image bytes written into one preview; images past it stay unloaded. */
export const INLINE_IMAGES_MAX_BYTES = 10 * 1_048_576;

/**
 * The root-relative path for an `img src`, or null when it is not a file in the report's folder or below
 * (the same reach the live page frame has).
 */
export function reportImagePath(src: string, reportDir: string): string | null {
  const raw = src.trim().replace(/[?#].*$/, "");
  if (!raw || raw.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const parts = decoded.split("/").filter((p) => p !== "" && p !== ".");
  const ext = parts.at(-1)?.split(".").pop()?.toLowerCase() ?? "";
  if (!MIME[ext] || parts.some((p) => p.startsWith(".") || p.includes("\\"))) return null;
  return [reportDir, ...parts].filter(Boolean).join("/");
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** `html` with its local images embedded; unchanged when it has none that can be read.
 *  `load` gets each path URL-encoded, ready for the file route. */
export async function inlineReportImages(
  html: string,
  reportDir: string,
  load: (path: string) => Promise<Blob>,
): Promise<string> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const images = new Map<string, Element[]>();
  for (const img of doc.querySelectorAll("img[src]")) {
    const path = reportImagePath(img.getAttribute("src") ?? "", reportDir);
    if (path) images.set(path, [...(images.get(path) ?? []), img]);
  }
  let used = 0;
  let changed = false;
  for (const [path, elements] of images) {
    try {
      // Encoded per segment: a name holding "%", "#" or "?" must not be re-read as URL syntax (nor "%2e%2e" as "..").
      const blob = await load(path.split("/").map(encodeURIComponent).join("/"));
      if (used + blob.size > INLINE_IMAGES_MAX_BYTES) continue;
      used += blob.size;
      const type = MIME[path.split(".").pop()!.toLowerCase()]!;
      const url = await toDataUrl(new Blob([blob], { type }));
      for (const el of elements) el.setAttribute("src", url);
      changed = true;
    } catch {
      // A missing or refused file just stays unloaded.
    }
  }
  return changed ? doc.documentElement.outerHTML : html;
}
