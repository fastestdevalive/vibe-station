import { SESSION_ID_REGEX, WORKTREE_ID_REGEX, fileTargetHref } from "./classifyLink";
import { splitLineSuffix, stripTrailing } from "./parsePathRef";

/**
 * The one text tokenizer for link candidates, shared by the markdown plugin
 * (`remarkLinkifyPaths`) and plain tool text (`LinkedText`). Pure and linear:
 * a whitespace split, then anchored regexes per token.
 */

const PATH_PREFIX = /^(?:\.{1,2}\/|\/|~\/)/;
/** A path with at least one folder and a file extension; optional `:12`, `:12:5`, `:10-20`, `#L10-L20`. */
const PATH_REGEX =
  /^(?:\.{1,2}\/|\/|~\/)?(?:[\w@-][\w@.-]*\/|\.[\w@.-]+\/)+[\w@-][\w@.-]*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L?\d+)?)?$/;
/** A bare file name: only well-known extensions, so ordinary dotted words stay text. */
const BARE_FILE_REGEX =
  /^[\w-][\w.-]*\.(?:md|mdx|ts|tsx|js|jsx|mjs|cjs|rs|json|toml|yaml|yml|py|go|css|scss|html|sh|txt|lock)(?::\d+(?::\d+|-\d+)?)?$/;
const LOCAL_DEV_REGEX = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d{1,5})(?:\/\S*)?$/i;
/** Folder: ends with `/`. Bare text needs 2+ segments (`src/lib/`); inline code allows 1 (`docs/`). */
const DIR_REGEX = /^(?:\.{1,2}\/|\/|~\/)?(?:[\w@-][\w@.-]*\/|\.[\w@.-]+\/)+$/;
/**
 * Line-start grep/rustc output: `path:line[:col]:text` with no space after the last colon.
 * Group 1 is the candidate path ref; the `:` after it and the rest stay plain text.
 */
const LINE_START_REGEX = /^([^\s:][^\s]*?:\d+(?::\d+)?):(?=\S)/;

/** Split wrapping ( [ < ' " and trailing punctuation / unbalanced ) ] off a whitespace-delimited token. */
function stripTokenEnclosures(raw: string): { token: string; prefix: string; suffix: string } {
  const start = /^[([<'"]*/.exec(raw)?.[0].length ?? 0;
  const token = stripTrailing(raw.slice(start), `.,;:!?'">`);
  return { token, prefix: raw.slice(0, start), suffix: raw.slice(start + token.length) };
}

/** `example.com/x`: a dotted first segment that does not start with `.` is a host, not a folder. */
function firstSegmentIsHost(token: string): boolean {
  const first = token.replace(PATH_PREFIX, "").split("/")[0] ?? "";
  return first.includes(".") && !first.startsWith(".");
}

type PathRefType = "file" | "local-dev" | "dir" | null;

export function getPathRefType(token: string, opts: { inline?: boolean } = {}): PathRefType {
  if (!token || token.length > 512) return null;
  if (token.endsWith("/")) {
    const segments = token.replace(PATH_PREFIX, "").split("/").filter(Boolean).length;
    return DIR_REGEX.test(token) && !firstSegmentIsHost(token) && segments >= (opts.inline ? 1 : 2) ? "dir" : null;
  }
  if (LOCAL_DEV_REGEX.test(token)) return "local-dev";
  if (BARE_FILE_REGEX.test(token)) return "file";
  return PATH_REGEX.test(token) && !firstSegmentIsHost(token) ? "file" : null;
}

/** `vst://open?path=..&line=..&end=..` for a file token (`a.rs`, `a.rs:10`, `a.rs:10-20`, `a.rs#L10-L20`). */
export function buildFileUrl(token: string): string {
  const { path, line, endLine } = splitLineSuffix(token);
  return fileTargetHref({ path, line, endLine });
}

/** A piece of a text run: plain text, or a candidate link. `start` is the offset in the tokenized text. */
export type Segment =
  | { kind: "text"; text: string; start: number }
  | { kind: "link"; text: string; href: string; start: number };

export interface TokenizeOptions {
  /** Stop linking after this many links (the rest stays plain text). */
  maxLinks?: number;
  /** Cap on session/worktree id CANDIDATES (they only render as links once the id is known). */
  maxEntities?: number;
}

/** Per-block link cap (Decision 5). */
export const MAX_LINKS_PER_BLOCK = 200;
/** Per-block cap on id candidates, separate so words like `utf-8` never eat the file-link budget. */
export const MAX_ENTITY_CANDIDATES_PER_BLOCK = 200;

/** `vst://session|worktree?id=` for a session / worktree id token, else null. */
export function entityHrefFor(token: string): string | null {
  if (token.length > 128) return null;
  if (SESSION_ID_REGEX.test(token)) return `vst://session?id=${encodeURIComponent(token)}`;
  if (WORKTREE_ID_REGEX.test(token)) return `vst://worktree?id=${encodeURIComponent(token)}`;
  return null;
}

const COMMIT_REGEX = /^[0-9a-f]{7,40}$/;
const FORGE_REF_REGEX = /^#(\d{1,5})$/;
/** Words that make a single-digit `#N` safe to link (`PR #7`, `fixes #3`, `pull request #2`). */
const FORGE_CONTEXT_WORDS = /^(?:pr|prs|issue|issues|request|fix|fixes|fixed|close|closes|closed|resolve|resolves)$/i;

/**
 * `vst://commit?sha=` for a whole-token short/full sha, else null. Bare text needs a digit AND a letter
 * (kills words like `defaced` and numbers like `1234567`); inline code needs at least one letter.
 */
export function commitHrefFor(token: string, opts: { inline?: boolean } = {}): string | null {
  if (!COMMIT_REGEX.test(token)) return null;
  const hasLetter = /[a-f]/.test(token);
  const hasDigit = /\d/.test(token);
  if (opts.inline ? !hasLetter : !(hasLetter && hasDigit)) return null;
  return `vst://commit?sha=${token}`;
}

/** `vst://ref?n=` for `#123` (1 digit only after a PR/issue word), else null. */
export function forgeRefHrefFor(token: string, prevWord: string | undefined): string | null {
  const m = FORGE_REF_REGEX.exec(token);
  if (!m || !m[1]) return null;
  if (m[1].length < 2 && !(prevWord && FORGE_CONTEXT_WORDS.test(prevWord))) return null;
  return `vst://ref?n=${m[1]}`;
}

/** The word before `parts[i]` on the same line (enclosures/punctuation stripped), if any. */
function prevWordOf(parts: string[], i: number): string | undefined {
  const gap = parts[i - 1];
  if (gap === undefined || gap.includes("\n")) return undefined;
  const word = parts[i - 2];
  return word ? stripTokenEnclosures(word).token : undefined;
}

/** A bare file preceded on its line by a non-path directory-ish token (`docs/My Plan.md`) is not a link. */
function followsPathPrefix(parts: string[], idx: number): boolean {
  for (let i = idx - 1; i >= 0; i--) {
    const p = parts[i];
    if (!p || /^\s+$/.test(p)) {
      if (p && p.includes("\n")) break;
      continue;
    }
    const prev = stripTokenEnclosures(p);
    if (/[.,;:!?]/.test(prev.suffix)) break;
    if (prev.token.includes("/")) return getPathRefType(prev.token) === null;
  }
  return false;
}

/**
 * Split `text` into plain-text and link segments. Adjacent plain text is merged; the segments
 * concatenate back to exactly `text`.
 */
export function tokenize(text: string, opts: TokenizeOptions = {}): Segment[] {
  const out: Segment[] = [];
  let budget = opts.maxLinks ?? MAX_LINKS_PER_BLOCK;
  let entityBudget = opts.maxEntities ?? MAX_ENTITY_CANDIDATES_PER_BLOCK;
  const pushText = (value: string, start: number) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last && last.kind === "text") last.text += value;
    else out.push({ kind: "text", text: value, start });
  };
  /** `before` + a link over `token` + `after`, starting at offset `at`. */
  const pushLink = (at: number, before: string, token: string, href: string, after: string) => {
    pushText(before, at);
    out.push({ kind: "link", text: token, href, start: at + before.length });
    pushText(after, at + before.length + token.length);
  };

  const parts = text.split(/(\s+)/);
  let consumed = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    const at = consumed;
    consumed += part.length;
    if (!part || /^\s+$/.test(part) || (budget <= 0 && entityBudget <= 0)) {
      pushText(part, at);
      continue;
    }

    const { token, prefix, suffix } = stripTokenEnclosures(part);
    let refType = getPathRefType(token);
    if (budget > 0 && refType === "file" && !token.includes("/") && followsPathPrefix(parts, i)) refType = null;

    if (refType && budget > 0) {
      budget--;
      // file and dir share vst://open
      pushLink(at, prefix, token, refType === "local-dev" ? `http://${token}` : buildFileUrl(token), suffix);
      continue;
    }

    // A session / worktree id, commit sha or `#N` candidate: rendered as a link only once the id is known
    // to the server store / the daemon confirms the commit / the repo has a known forge (EntityLinks).
    const entityHref =
      !refType && entityBudget > 0
        ? (entityHrefFor(token) ?? commitHrefFor(token) ?? forgeRefHrefFor(token, prevWordOf(parts, i)))
        : null;
    if (entityHref) {
      entityBudget--;
      pushLink(at, prefix, token, entityHref, suffix);
      continue;
    }

    // `src/a.rs:12:use x` — the line-start rule: a `path:line[:col]:` run at the start of a line.
    const prev = parts[i - 1];
    const atLineStart = i === 0 || (prev !== undefined && /^\s+$/.test(prev) && prev.includes("\n"));
    const lineRef = atLineStart ? LINE_START_REGEX.exec(part)?.[1] : undefined;
    if (budget > 0 && lineRef && getPathRefType(lineRef) === "file") {
      budget--;
      pushLink(at, "", lineRef, buildFileUrl(lineRef), part.slice(lineRef.length));
      continue;
    }

    pushText(part, at);
  }
  return out;
}
