/**
 * Split a growing markdown source into its finished top-level blocks and the tail still being written (MINIMAL-UI
 * M11: a streaming message re-parses only its tail; the finished blocks are memoized).
 *
 * A split point is the start of a line that begins a NEW top-level block no matter what follows or precedes it: it
 * comes after a blank line, outside any fence, is not indented (no list/code continuation), is not a list item,
 * block quote or table row (those can continue the block above), and its line is complete (so its first characters
 * cannot still change: "1" might become "1. item") or already starts with a letter. Rendering each chunk separately then gives the same block
 * sequence as rendering the whole source, so a message that stops streaming and renders whole does not move.
 * A source with link reference definitions (`[x]: url`, footnotes) is never split: a definition can apply to any
 * block. Nor is one with a raw HTML block (an unfenced line starting with `<`): its blank lines do not end it.
 * Pure and linear in the source.
 */
export interface MdBlocks {
  /** Finished blocks, in order; their concatenation plus `tail` is the source. */
  stable: string[];
  tail: string;
}

const REF_DEF = /^ {0,3}\[[^\]]+\]:/m;
const CONTINUES = /^(?:[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|>|\|)/;

export function splitStableBlocks(src: string): MdBlocks {
  if (!src || REF_DEF.test(src)) return { stable: [], tail: src };
  const cuts: number[] = [];
  let open: { ch: string; len: number } | null = null;
  let prevBlank = false;
  let at = 0;
  while (at < src.length) {
    const nl = src.indexOf("\n", at);
    if (nl < 0) {
      // The last line is still being written: a split point only if its first character already rules out every
      // continuation (a letter can never start a list item, quote, table row or indented line).
      if (!open && prevBlank && /\p{L}/u.test(src[at]!)) cuts.push(at);
      break;
    }
    const line = src.slice(at, nl);
    if (open) {
      const c = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line);
      const marker = c?.[1] ?? "";
      if (marker && marker[0] === open.ch && marker.length >= open.len) open = null;
      prevBlank = false;
    } else {
      if (/^ {0,3}</.test(line)) return { stable: [], tail: src };
      const blank = line.trim() === "";
      if (!blank && prevBlank && at > 0 && !/^\s/.test(line) && !CONTINUES.test(line)) cuts.push(at);
      const o = /^ {0,3}(`{3,})[^`]*$|^ {0,3}(~{3,})/.exec(line);
      const marker = o?.[1] ?? o?.[2] ?? "";
      if (marker) open = { ch: marker[0] ?? "`", len: marker.length };
      prevBlank = blank;
    }
    at = nl + 1;
  }
  if (!cuts.length) return { stable: [], tail: src };
  const stable: string[] = [];
  let from = 0;
  for (const c of cuts) {
    stable.push(src.slice(from, c));
    from = c;
  }
  return { stable, tail: src.slice(from) };
}
