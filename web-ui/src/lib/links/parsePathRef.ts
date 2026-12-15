export interface ParsedPathRef {
  path: string;
  line?: number;
  col?: number;
  /** Inclusive range end (`:10-20`, `#L10-L20`); only set when greater than `line`. */
  endLine?: number;
}

/**
 * Split a trailing `:line[:col]`, `:a-b`, `#La[-[L]b]` suffix off `str`.
 * `end <= start` is dropped. Windows drive prefixes (`C:`) are not a suffix.
 */
export function splitLineSuffix(str: string): ParsedPathRef {
  const range = (line: number, end: string | undefined) => {
    const e = end === undefined ? NaN : parseInt(end, 10);
    return e > line ? { endLine: e } : {};
  };
  const hash = /#L(\d+)(?:-L?(\d+))?$/.exec(str);
  if (hash?.[1] !== undefined) {
    const line = parseInt(hash[1], 10);
    return { path: str.slice(0, hash.index), line, ...range(line, hash[2]) };
  }
  const m = /:(\d+)(?:-(\d+)|:(\d+))?$/.exec(str);
  // Index 1 after a letter is a drive (`C:12`), index 0 has no path at all.
  if (m?.[1] !== undefined && (m.index > 1 || (m.index === 1 && !/[a-zA-Z]/.test(str[0] ?? "")))) {
    const line = parseInt(m[1], 10);
    return {
      path: str.slice(0, m.index),
      line,
      ...(m[3] !== undefined ? { col: parseInt(m[3], 10) } : {}),
      ...range(line, m[2]),
    };
  }
  return { path: str };
}

const TRAILING_PUNCT = `.,;:!?'"`;
const count = (s: string, ch: string) => s.split(ch).length - 1;

/** Drop trailing punctuation and unbalanced `)` / `]` (`(see x/y.md),` -> `(see x/y.md`). */
export function stripTrailing(s: string, punct = TRAILING_PUNCT): string {
  for (;;) {
    const last = s[s.length - 1];
    if (last === undefined) return s;
    const opener = last === ")" ? "(" : last === "]" ? "[" : null;
    if (!punct.includes(last) && !(opener && count(s, last) > count(s, opener))) return s;
    s = s.slice(0, -1);
  }
}

const wrappedIn = (s: string, open: string, close: string) => s.startsWith(open) && s.endsWith(close);

/** A link href / token as a file reference: enclosures and punctuation stripped, line suffix split, percent-decoded. */
export function parsePathRef(raw: string): ParsedPathRef | null {
  let str = raw.trim();
  if (wrappedIn(str, "<", ">") || wrappedIn(str, '"', '"') || wrappedIn(str, "'", "'")) str = str.slice(1, -1).trim();
  // An unpaired leading bracket (`(see x/y.md),`) goes; a fully wrapped token loses both.
  while (str.startsWith("(") && !str.endsWith(")")) str = str.slice(1);
  while (str.startsWith("[") && !str.endsWith("]")) str = str.slice(1);
  while (wrappedIn(str, "(", ")") || wrappedIn(str, "[", "]")) str = str.slice(1, -1).trim();

  // `see x/y.md`: keep the last word when it looks like a path.
  const lastWord = /\s/.test(str) ? str.split(/\s+/).pop() : undefined;
  if (lastWord !== undefined && /[/\\.]/.test(lastWord)) str = lastWord;

  str = stripTrailing(str);
  if (!str) return null;

  const { path: rawPath, ...suffix } = splitLineSuffix(str);
  // Backslashes become `/` unless the path is a Windows drive path.
  let path = /^[a-zA-Z]:[\\/]/.test(rawPath) ? rawPath : rawPath.replace(/\\/g, "/");
  try {
    path = decodeURIComponent(path);
  } catch {
    // bad escape sequence: keep the raw string
  }
  return path ? { path, ...suffix } : null;
}
