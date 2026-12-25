import { Fragment, memo, useMemo, type ComponentPropsWithoutRef, type MouseEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { DiffView } from "@/components/preview/DiffView";
import { MarkdownLink } from "@/components/links/MarkdownLink";
import { fileTargetHref, linkUrlTransform } from "@/lib/links/classifyLink";
import { dispatchLink } from "@/lib/links/linkHandlers";
import { canLink, useLinkContext } from "@/components/links/LinkContextReact";
import { LinkedText } from "@/components/links/LinkedText";
import { REMARK_PLUGINS_LINKIFY } from "@/lib/links/remarkLinkifyPaths";
import { toolFileTarget } from "@/lib/links/toolPathHints";
import type { LinkContext } from "@/lib/links/types";
import type { ToolDiff } from "@/api/types";
import { ScrollRegion } from "./ScrollRegion";
import { useRowOpen, useRowUiStore } from "./rowUiState";
import { FileEditTool } from "./diff/FileEditTool";
import { ToolEntryHeaderRow } from "./ToolEntryHeaderRow";
import { SpawnedAgentsTree } from "./SpawnedAgentsTree";
import { isCommandUnknown } from "./spawnCommand";
import { spawnSummary, type RunSpawns } from "./spawnedAgents";
import { hiddenLinesBetween, isFileEditTool } from "./diff/editBlockModel";
import { useCompactToolBlocks } from "@/hooks/useCompactToolBlocks";
import { mutationEntryDefaultOpen } from "./toolEntryDefaults";
import { FindText } from "./find/FindText";
import { useFindMarks } from "./find/FindMarksContext";
import { rehypeFindMarks } from "@/lib/rehypeFindMarks";
import {
  capForDisplay,
  extractToolDiffs,
  omittedDiffBytes,
  isWriteToolName,
  looksLikeUnifiedDiff,
  prettyToolInput,
  relativize,
  splitPath,
  summarizeToolInput,
  type ToolCallEntry,
  isToolPending,
} from "./toolFormat";

const NO_FILE_CTX: LinkContext = { api: null, contextId: null, scope: "worktree" };
const PLAIN_PLUGINS = [remarkGfm];

const BASH_TOOL_NAMES = new Set(["bash", "terminal"]);
// Read-only/search tool names (Claude Code native names, lowercased).
// ACP sessions use toolKind instead — see below.
const READ_ONLY_TOOL_NAMES = new Set(["read", "ls", "glob", "grep", "websearch", "webfetch", "task", "todowrite"]);

interface ToolRunSummaryProps {
  tools: ToolCallEntry[];
  /** True while this run is the trailing item of an active turn — any tool
   *  inside it still missing a result is genuinely in flight (a turn can fire
   *  several tool calls before results calls, not just the last one). */
  live?: boolean;
  /** Absolute working directory — paths are shown relative to it. */
  cwd?: string;
  /** Stable key for this row within the `MessageList` — used to persist the
   *  run's open/closed state across virtualized unmount/remount. */
  rowKey?: string;
  /** Set when the run holds spawn commands: the agents they started. */
  spawns?: RunSpawns | undefined;
}

/**
 * Shallow equality for a single `ToolCallEntry`, recursing the same comparison
 * over its nested `children` (a Task's bracketed sub-thread). References
 * (`toolInput`, `diffs`, `locations`) are compared by identity; primitives
 * (`id`, `toolName`, `toolKind`, `status`, `result?.content`, `result?.isError`)
 * by value. Callback props are never compared — this is data-only.
 */
function toolEqual(a: ToolCallEntry, b: ToolCallEntry): boolean {
  if (a.id !== b.id) return false;
  if (a.toolName !== b.toolName) return false;
  if (a.toolKind !== b.toolKind) return false;
  if (a.status !== b.status) return false;
  if (a.toolInput !== b.toolInput) return false;
  if ((a.result?.content ?? undefined) !== (b.result?.content ?? undefined)) return false;
  if ((a.result?.isError ?? undefined) !== (b.result?.isError ?? undefined)) return false;
  if (a.resultTs !== b.resultTs) return false;
  if (a.toolCallId !== b.toolCallId) return false;
  if (a.diffs !== b.diffs) return false;
  if (a.locations !== b.locations) return false;
  return toolsEqual(a.children, b.children);
}

function toolsEqual(a: ToolCallEntry[] | undefined, b: ToolCallEntry[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    // `a.length === b.length` above guarantees both indices are in range.
    if (!toolEqual(a[i]!, b[i]!)) return false;
  }
  return true;
}

/**
 * Custom `React.memo` comparator for `ToolRunSummary`. Compares `live`, `cwd`,
 * `tools.length`, and every tool's data fields (recursing into `children`);
 * ignores callback props. Exported for tests.
 */
export function toolRunSummaryPropsEqual(a: ToolRunSummaryProps, b: ToolRunSummaryProps): boolean {
  if (a.live !== b.live) return false;
  if (a.cwd !== b.cwd) return false;
  if (a.rowKey !== b.rowKey) return false;
  if (!toolsEqual(a.tools, b.tools)) return false;
  return spawnsEqual(a.spawns, b.spawns);
}

function spawnsEqual(a: RunSpawns | undefined, b: RunSpawns | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.loaded !== b.loaded || a.selfId !== b.selfId) return false;
  if (a.callIds.join() !== b.callIds.join() || a.rows.length !== b.rows.length) return false;
  return a.rows.every((x, i) => {
    const y = b.rows[i]!;
    if (x.key !== y.key || x.kind !== y.kind) return false;
    if (x.kind !== "agent" || y.kind !== "agent") return true;
    return x.session === y.session && x.record === y.record && x.ended === y.ended;
  });
}

// Tool names that describe the same kind of action fold into one bucket so
// the summary doesn't read e.g. "searched 1 time, searched 2 times" for a
// Grep + Glob mix.
const TOOL_ALIASES: Record<string, string> = {
  grep: "search",
  glob: "search",
  multiedit: "edit",
  // One-line insurance (5.5): any session reporting no `toolKind` at all
  // still buckets "terminal" with bash instead of regressing to the
  // unbounded per-command header.
  terminal: "bash",
};

// Decision 11 — `toolKind` is low-cardinality and reliable (real transcripts
// contain only execute/read/edit/think/other/fetch); `toolName` is often the
// FULL COMMAND STRING in an ACP session, so keying on it (the old bug)
// guarantees one clause per call and an unbounded header. Task is matched by
// NAME first — its `toolKind` is "think", shared with the plain Think tool.
const KIND_BUCKET: Record<string, string> = {
  execute: "bash",
  read: "read",
  edit: "edit",
  search: "search",
  fetch: "fetch",
  think: "think",
};

function isTask(t: ToolCallEntry): boolean {
  return t.toolName.toLowerCase() === "task";
}

// Order in which phrases appear when several kinds of tools ran in the same
// burst (mirrors Claude Code's own ordering, e.g. "Read 1 file, ran 1 shell
// command").
const PHRASE_ORDER = ["read", "write", "edit", "bash", "search", "task"];
const PHRASE_FNS: Record<string, (n: number) => string> = {
  read: (n) => `read ${n} file${n === 1 ? "" : "s"}`,
  write: (n) => `wrote ${n} file${n === 1 ? "" : "s"}`,
  edit: (n) => `edited ${n} file${n === 1 ? "" : "s"}`,
  bash: (n) => `ran ${n} shell command${n === 1 ? "" : "s"}`,
  search: (n) => `searched ${n} time${n === 1 ? "" : "s"}`,
  task: (n) => `delegated to ${n} subagent${n === 1 ? "" : "s"}`,
};

// Header is bounded at four clauses plus "+N more" (5.4), independent of run
// length — a 20-call or 200-call run of the same kinds must produce the
// exact same header text.
const MAX_CLAUSES = 4;
// A name-derived fallback label is truncated (5.3) so one stray tool with a
// very long name (or, on an ACP session, a full command string) can never
// restore the old per-call-clause behavior.
const FALLBACK_LABEL_MAX = 24;

function summarizeGroup(tools: ToolCallEntry[]): string {
  const counts = new Map<string, number>();
  // Bucket key -> the first original-cased tool name seen for it, so an
  // unrecognized tool (e.g. "TodoWrite") falls back to its real name instead
  // of a lowercased one ("used TodoWrite 2 times", not "used todowrite...").
  const displayName = new Map<string, string>();
  for (const t of tools) {
    const raw = t.toolName.toLowerCase();
    const isWrite = isWriteToolName(t.toolName);
    const key = isTask(t) ? "task" : isWrite ? "write" : (KIND_BUCKET[t.toolKind ?? ""] ?? TOOL_ALIASES[raw] ?? raw);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!displayName.has(key)) displayName.set(key, t.toolName);
  }
  const seen = new Set<string>();
  const parts: string[] = [];
  const pushKey = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const n = counts.get(key);
    if (!n) return;
    const fn = PHRASE_FNS[key];
    if (fn) {
      parts.push(fn(n));
      return;
    }
    const rawLabel = displayName.get(key) ?? key;
    const label = rawLabel.length > FALLBACK_LABEL_MAX ? `${rawLabel.slice(0, FALLBACK_LABEL_MAX)}…` : rawLabel;
    parts.push(`used ${label} ${n} time${n === 1 ? "" : "s"}`);
  };
  for (const key of PHRASE_ORDER) pushKey(key);
  for (const key of counts.keys()) pushKey(key);
  const shown = parts.length > MAX_CLAUSES ? parts.slice(0, MAX_CLAUSES) : parts;
  const overflow = parts.length - shown.length;
  const text = overflow > 0 ? `${shown.join(", ")}, +${overflow} more` : shown.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * One tool call inside an expanded run: a single borderless row (icon + name
 * + inline input) — the call and its result are ONE element, not two. A
 * small chevron toggles the merged detail (pretty input + result/diff) only
 * when there's more to show than the inline summary. While running, a
 * spinner replaces the chevron in place of a separate "result" row; once
 * done, a quiet checkmark marks completion when there's no detail to expand
 * into (an empty-output Bash call, say) so it doesn't read as still pending.
 */
function ToolRunEntryRow({ tool, running, cwd }: { tool: ToolCallEntry; running: boolean; cwd?: string }) {
  const [compactToolBlocks] = useCompactToolBlocks();
  const name = tool.toolName.toLowerCase();
  const isBash = BASH_TOOL_NAMES.has(name) || tool.toolKind === "execute";
  // Collapse read-only/search tools — no mutation happened, diffs aren't relevant.
  // Check toolKind first (reliable for ACP sessions where toolName is prose);
  // fall back to name matching for native Claude Code sessions.
  const isReadOnly =
    tool.toolKind === "read" ||
    tool.toolKind === "search" ||
    tool.toolKind === "fetch" ||
    tool.toolKind === "think" ||
    READ_ONLY_TOOL_NAMES.has(name);
  const diffs = extractToolDiffs(tool);
  const hasDiffs = !!diffs && diffs.length > 0;
  // Only tools that show a diff (edit/write/delete/move) start expanded.
  // Everything else — notably MCP tools (Playwright navigate/click/…, kind
  // "other") — stays collapsed so raw input JSON doesn't flood the transcript.
  const isMutation =
    hasDiffs || tool.toolKind === "edit" || tool.toolKind === "delete" || tool.toolKind === "move" || isWriteToolName(tool.toolName);
  const [open, setOpen] = useRowOpen(
    `tool:${tool.id}`,
    mutationEntryDefaultOpen({ compactToolBlocks, isBash, isReadOnly, isMutation }),
  );
  // For bash/execute tools, `locations` holds the cwd directory, not a file —
  // skip it so the cwd path isn't shown inline as if it were the command. No
  // known bash adapter populates locations with anything else today.
  const inlineFull = summarizeToolInput(tool.toolInput, isBash ? undefined : tool.locations, cwd);
  // Only read/edit/write tools report a file path inline — split it so the
  // basename renders brightly and stays visible while the directory ellipsizes
  // from the left. Search (grep/glob pattern), fetch (URL), think, and bash
  // (command) all stay a single muted string. `toolKind` is reliable for ACP
  // sessions; fall back to native tool names otherwise.
  const isPathTool =
    tool.toolKind === "read" ||
    tool.toolKind === "edit" ||
    isWriteToolName(tool.toolName) ||
    name === "read";
  const isPathInline = !isBash && isPathTool && inlineFull.length > 0;
  // For file-path tools the basename leads the header (bright, left-aligned —
  // consistent whether or not there's a directory); the directory moves into
  // the expanded body as a leading line before the content preview, so it
  // never competes with the filename for the right edge.
  const pathParts = isPathInline ? splitPath(inlineFull) : null;
  // Cap long inline text (e.g. Task tool prompts) so it doesn't overflow the row.
  const INLINE_CAP = 80;
  const inline = inlineFull.length > INLINE_CAP ? `${inlineFull.slice(0, INLINE_CAP)}…` : inlineFull;
  const pretty = prettyToolInput(tool.toolInput);
  // `toolInput` is often `{}` for an ACP adapter that reports the target via
  // `locations` instead (see summarizeToolInput) — an empty-object body adds
  // nothing over the inline location text above, so don't expand into one.
  // For OpenCode bash calls, toolInput is `{ cwd: '/path' }` — useless metadata
  // that confuses the user when shown as a JSON body; treat it as no body.
  const inputKeys =
    isBash && tool.toolInput != null && typeof tool.toolInput === "object"
      ? Object.keys(tool.toolInput as Record<string, unknown>)
      : null;
  const isCwdOnlyInput = inputKeys !== null && inputKeys.length === 1 && inputKeys[0] === "cwd";
  const hasInputBody = !isCwdOnlyInput && tool.toolInput != null && pretty !== "undefined" && pretty !== "{}";
  const result = tool.result;
  const resultText = result?.content ? capForDisplay(result.content) : "";
  const hasResultBody = resultText.length > 0;
  const isError = !!result?.isError || tool.status === "failed";
  // Structured diffs win over the heuristic text-sniffing path (Decision 3).
  const isDiff = !hasDiffs && !isError && hasResultBody && looksLikeUnifiedDiff(resultText);
  // Phase 6 — a Task's bracketed sub-thread (Decision 4) also expands the row,
  // even when the Task call itself has no input/result/diff body of its own.
  const hasChildren = !!tool.children && tool.children.length > 0;
  const hasBody = hasInputBody || hasResultBody || hasDiffs || hasChildren;
  const done = tool.status ? tool.status === "completed" : (!hasBody && !!result);
  const findMarks = useFindMarks();
  const findInAll = findMarks?.scope === "all";
  // Links resolve through the chat's context; without one (or without a file context) text stays plain.
  const linkCtx = useLinkContext();
  const linkable = canLink(linkCtx);
  const mdCtx = linkCtx ?? NO_FILE_CTX;
  const mdComponents = useMemo(
    () => ({
      a: ({ href, children }: ComponentPropsWithoutRef<"a">) => (
        <MarkdownLink href={href} ctx={mdCtx}>
          {children}
        </MarkdownLink>
      ),
    }),
    [mdCtx],
  );
  // The raw path (the daemon resolves it against the cwd) + start line, only for read/edit/write rows.
  const fileTarget = linkable && isPathInline ? toolFileTarget(tool) : null;
  const openFile = (ev: MouseEvent<HTMLAnchorElement>) => {
    ev.preventDefault();
    if (!fileTarget || !linkCtx) return;
    dispatchLink({ kind: "file", ...fileTarget }, { ...linkCtx, ...(cwd ? { cwd } : {}) }, ev.nativeEvent);
  };
  // Code font is for real commands and search patterns only; every other inline label is chat text.
  const inlineIsCode = isBash || tool.toolKind === "search" || name === "grep" || name === "glob";
  const verb = isBash ? "Ran" : tool.toolName;

  return (
    <div className={`chat-tool-entry${isError ? " chat-tool-entry--error" : ""}`}>
      <ToolEntryHeaderRow
        tool={tool}
        isBash={isBash}
        hasBody={hasBody}
        open={open}
        onToggle={() => setOpen((v) => !v)}
        pathParts={pathParts}
        fileTarget={fileTarget}
        inline={inline}
        inlineIsCode={inlineIsCode}
        findInAll={findInAll}
        verb={verb}
        running={running}
        isError={isError}
        done={done}
        onOpenFile={openFile}
      />
      {open && hasBody ? (
        <div className="chat-tool-entry__body">
          {pathParts && pathParts.dir ? (
            <div className="chat-tool-entry__dir">
              {fileTarget ? (
                <MarkdownLink href={fileTargetHref(fileTarget)} ctx={mdCtx}>
                  <code>{pathParts.dir + pathParts.name}</code>
                </MarkdownLink>
              ) : (
                <code>{pathParts.dir + pathParts.name}</code>
              )}
            </div>
          ) : null}
          {hasInputBody && !hasDiffs ? (
            <ScrollRegion label="Tool input" className="scroll-region--tool">
              <pre className="chat-tool-entry__pre">
                <code>{findInAll ? <FindText text={pretty} keyPrefix={`t:${tool.id}/input`} /> : pretty}</code>
              </pre>
            </ScrollRegion>
          ) : null}
          {hasDiffs ? (
            <ToolDiffList diffs={diffs!} cwd={cwd} />
          ) : null}
          {hasResultBody ? (
            isDiff ? (
              <ScrollRegion label="Diff" className="scroll-region--diff">
                <DiffView diffText={resultText} />
              </ScrollRegion>
            ) : isBash ? (
              <div className="chat-tool-entry__md workspace-markdown-preview">
                <ReactMarkdown
                  remarkPlugins={linkable && !findInAll ? REMARK_PLUGINS_LINKIFY : PLAIN_PLUGINS}
                  rehypePlugins={findInAll && findMarks ? [rehypeFindMarks({ terms: findMarks.terms, keyPrefix: `t:${tool.id}/output` })] : undefined}
                  urlTransform={linkUrlTransform}
                  components={mdComponents}
                >
                  {resultText}
                </ReactMarkdown>
              </div>
            ) : (
              <ScrollRegion label="Tool output" className="scroll-region--tool">
                <pre className="chat-tool-entry__pre">
                  <code>{findInAll ? <FindText text={resultText} keyPrefix={`t:${tool.id}/output`} /> : <LinkedText text={resultText} />}</code>
                </pre>
              </ScrollRegion>
            )
          ) : null}
          {hasChildren ? (
            <div className="chat-tool-entry__children">
              {tool.children!.map((child) => (
                <ToolRunEntryRow key={child.id} tool={child} running={false} cwd={cwd} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Renders a tool call's structured diffs. This is the legacy renderer: it only
 * runs for a ToolRunEntryRow, i.e. a tool `isFileEditTool` rejected — a nested
 * child tool of a Task row, or a non-file-edit tool that still carries
 * structured diffs. File edits in a run render through FileEditTool instead.
 * A server-trimmed whole-file edit
 * arrives as several hunks of the same path, so consecutive same-path hunks
 * are separated by a non-interactive "N lines hidden" row — the dropped lines
 * were never sent, so unlike the preview's context gaps this one is not
 * expandable.
 */
function ToolDiffList({ diffs, cwd }: { diffs: ToolDiff[]; cwd?: string }) {
  const names = diffs.map((d) => relativize(d.path, cwd));
  // ONE scroller for the whole list (like FileEditBlock): one tab stop, one label, one fade.
  const label = `Diff of ${names[0] ?? "file"}${names.length > 1 ? ` and ${names.length - 1} more` : ""}`;
  return (
    <ScrollRegion label={label} className="scroll-region--diff">
      {diffs.map((diff, i) => {
        const prev = i > 0 ? diffs[i - 1] : undefined;
        const hidden = prev ? hiddenLinesBetween(prev, diff) : 0;
        const omitted = omittedDiffBytes(diff);
        return (
          <Fragment key={`${diff.path}-${i}`}>
            {hidden > 0 ? (
              <div className="chat-diff-trimmed-gap">{`⋯ ${hidden} line${hidden === 1 ? "" : "s"} hidden`}</div>
            ) : null}
            {omitted !== null ? (
              <pre className="chat-tool-entry__pre">
                <code>{`Diff too large to display — ${omitted} bytes`}</code>
              </pre>
            ) : (
              <DiffView
                oldText={diff.oldText ?? ""}
                newText={diff.newText}
                oldStart={diff.oldStart}
                newStart={diff.newStart}
                filePath={names[i]}
              />
            )}
          </Fragment>
        );
      })}
    </ScrollRegion>
  );
}

/**
 * A run of consecutive tool calls (no text/thinking between them): the muted
 * summary line + caret and its rows, in order. A file-edit tool's row is its
 * edit block, whose header is the row (chevron, verb, file); every other tool
 * is a ToolRunEntryRow.
 */
export const ToolRunSummary = memo(
  function ToolRunSummary({ tools, live, cwd, rowKey, spawns }: ToolRunSummaryProps) {
  const openKey = rowKey != null ? `run:${rowKey}` : undefined;
  // A singleton run's summary line is a generic phrase ("Ran 1 shell
  // command") — start it expanded so the actual tool name + inline args
  // (in the entry row below) are visible without a click, matching what a
  // lone tool call used to show directly.
  const [open, setOpen] = useRowOpen(openKey, true);
  // Spawn commands fold behind their own flag, closed by default; the open state never follows the records.
  const [cmdOpen, setCmdOpen] = useRowOpen(rowKey != null ? `spawncmd:${rowKey}` : undefined, false);
  const rowUi = useRowUiStore();
  // Loaded and nothing to draw: the run is today's run.
  const tree = !!spawns && spawns.callIds.length > 0 && !(spawns.loaded && spawns.rows.length === 0);
  const isSpawn = (t: ToolCallEntry) => tree && spawns!.callIds.includes(t.id);
  const spawnTools = tree ? tools.filter(isSpawn) : [];
  // A call whose command has not arrived yet does not turn a spawn-only run into a mixed one.
  const spawnOnly = spawnTools.length > 0 && tools.every((t) => isSpawn(t) || (!!live && isToolPending(t) && isCommandUnknown(t)));
  const started = tree && spawns!.loaded ? spawnSummary(spawns!.rows) : null;
  const expanded = spawnOnly ? cmdOpen : open;
  const toggle = () => (spawnOnly ? setCmdOpen((v) => !v) : setOpen((v) => !v));
  const showDetails = (callId: string) => {
    if (spawnOnly) setCmdOpen(true);
    else {
      setOpen(true);
      setCmdOpen(true);
    }
    rowUi?.set(`tool:${callId}`, true, false);
  };
  const hasError = tools.some((t) => t.result?.isError || t.status === "failed");
  const hasPending = live && tools.some(isToolPending);
  const entry = (t: ToolCallEntry) =>
    isFileEditTool(t) ? (
      <FileEditTool key={t.id} tool={t} live={live} cwd={cwd} />
    ) : (
      <ToolRunEntryRow key={t.id} tool={t} running={!!live && isToolPending(t)} cwd={cwd} />
    );

  const spawnTree = tree ? <SpawnedAgentsTree rows={spawns!.rows} selfId={spawns!.selfId} rowKey={rowKey} onDetails={showDetails} /> : null;
  // In an open mixed run the tree sits under its fold line, else after the run.
  const treeInFold = expanded && !spawnOnly && spawnTools.length > 0;

  return (
    <div className="chat-tool-run">
      <button
        type="button"
        className="chat-tool-run__summary"
        aria-expanded={expanded}
        onClick={toggle}
      >
        <span className="chat-tool-run__caret" aria-hidden>
          {expanded ? "▾" : "▸"}
        </span>
        {/* The summary is no longer coloured red on failure (it read as alarming
            for an ordinary non-zero exit). Colour was the ONLY failure signal
            while the run is COLLAPSED, so carry it as a glyph instead — the
            information survives without the alarm. */}
        {hasError ? (
          <>
            <span className="chat-tool-run__warn" aria-hidden>
              ⚠
            </span>
            <span className="chat-tool-entry__sr">failed</span>
          </>
        ) : null}
        <span className={`chat-tool-run__text${hasError ? " chat-tool-run__text--error" : ""}`}>
          {(spawnOnly && started) || summarizeGroup(tools)}
        </span>
        {hasPending ? <span className="chat-spinner" aria-label="running" /> : null}
      </button>
      {expanded ? (
        <div className="chat-tool-run__body">
          {tools.map((t) => {
            if (!spawnOnly && isSpawn(t)) {
              // One fold for the run's spawn commands, where the first of them sat.
              if (t !== spawnTools[0]) return null;
              return (
                <Fragment key="spawn-fold">
                  <button type="button" className="chat-tool-run__summary spawn-fold" aria-expanded={cmdOpen} onClick={() => setCmdOpen((v) => !v)}>
                    <span className="chat-tool-run__caret" aria-hidden>
                      {cmdOpen ? "▾" : "▸"}
                    </span>
                    <span className="chat-tool-run__text">{started ?? summarizeGroup(spawnTools)}</span>
                  </button>
                  {cmdOpen ? spawnTools.map(entry) : null}
                  {spawnTree}
                </Fragment>
              );
            }
            return entry(t);
          })}
        </div>
      ) : null}
      {treeInFold ? null : spawnTree}
    </div>
  );
  },
  toolRunSummaryPropsEqual,
);
