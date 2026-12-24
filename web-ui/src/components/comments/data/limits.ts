/** Mirrors the limits in `rust/vst-types/src/comment_threads.rs`. */
export const MAX_COMMENTS = 500;
export const MAX_TEXT_BYTES = 8192;
export const MAX_QUOTE_BYTES = 2048;
export const RICH_SEND_MAX_COMMENTS = 200;

const encoder = new TextEncoder();

export function utf8Bytes(s: string): number {
  return encoder.encode(s).length;
}

/**
 * Cut `s` to at most `max` UTF-8 bytes on a code-point boundary (the daemon rejects a quote over 2 KB, so the
 * client truncates instead of failing the add).
 */
export function truncateUtf8(s: string, max: number): string {
  if (utf8Bytes(s) <= max) return s;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const n = utf8Bytes(ch);
    if (used + n > max) break;
    out += ch;
    used += n;
  }
  return out;
}
