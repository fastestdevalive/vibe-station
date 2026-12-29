import { Fragment, useEffect, useMemo, useState, type CSSProperties } from "react";
import { AlertTriangle, ChevronDown, ExternalLink, FileText } from "lucide-react";
import { countLines } from "@/preview/diffFromTexts";
import { ScrollRegion } from "../ScrollRegion";
import { DiffView } from "@/components/preview/DiffView";
import { api } from "@/api";
import { useWorkspaceStore, contextKey, isVibeContext } from "@/hooks/useStore";
import { dispatchLink } from "@/lib/links/linkHandlers";
import { useLinkContext } from "@/components/links/LinkContextReact";
import type { LinkContext } from "@/lib/links/types";
import type { FileScope, ToolDiff } from "@/api/types";
import { useRowOpen } from "../rowUiState";
import { FindText } from "../find/FindText";
import { useFindMarks } from "../find/FindMarksContext";
import { omittedDiffBytes, relativize, type ToolCallEntry } from "../toolFormat";
import { locate } from "@/lib/findTerms";
import { classifyEdit, diffRowCount, firstChangedLine, gapBetween, gapText, LONG_LINES, placeDiffs, SHOWN_LINES } from "./editBlockModel";
import "./diff.css";

export interface FileEditBlockProps {
  tool: ToolCallEntry;
  /** The (tool, path) unit: consecutive diffs of one path; empty until a diff arrives. */
  diffs: ToolDiff[];
  /** Position of this block within its tool (0 = the tool's own row key). */
  index?: number;
  cwd?: string;
  /** Initial fold state when the user has not toggled it. */
  defaultOpen?: boolean;
  /** True while the owning run is live and this tool has no result yet. */
  running?: boolean;
  worktreeId?: string | null;
}

/** What happened to the file, leading the bar like a run row's verb ("Ran"). */
const VERB: Record<string, string> = {
  edit: "Edited",
  binary: "Edited",
  new: "Created",
  delete: "Deleted",
  rename: "Renamed",
  failed: "Failed",
};

/**
 * Digits of the largest line number shown, so the gutter is only as wide as it
 * must be. Takes the PLACED diffs (the starts DiffView renders with).
 */
function gutterDigits(diffs: ToolDiff[]): number {
  let max = 1;
  for (const d of diffs) {
    const lastOld = (d.oldStart ?? 1) + Math.max(0, countLines(d.oldText ?? "") - 1);
    const lastNew = (d.newStart ?? 1) + Math.max(0, countLines(d.newText) - 1);
    max = Math.max(max, lastOld, lastNew);
  }
  return Math.max(2, String(max).length);
}

export function FileEditBlock({ tool, diffs, index = 0, cwd, defaultOpen = true, running = false, worktreeId }: FileEditBlockProps) {
  const rel = useMemo(() => diffs.map((d) => ({ ...d, path: relativize(d.path, cwd) })), [diffs, cwd]);
  const c = useMemo(() => classifyEdit(rel, { ...tool, locations: tool.locations?.map((l) => ({ ...l, path: relativize(l.path, cwd) })) }), [rel, tool, cwd]);
  const fullPath = rel[0]?.path ?? relativize(tool.locations?.[0]?.path ?? "", cwd);
  const key = index === 0 ? `tool:${tool.id}` : `tool:${tool.id}#${index}`;
  const long = c.lineCount > LONG_LINES;
  const [open, setOpen] = useRowOpen(key, defaultOpen && !c.collapsedByDefault);
  const [showAll, setShowAll] = useState(false);
  // The tools pane's context key, the same one `useLayout` uses, so Open file works in every kind of context.
  const activeContext = useWorkspaceStore(contextKey);
  const activeIsWorktree = useWorkspaceStore((s) => s.activeWorktreeId != null);
  const chatLinkCtx = useLinkContext();
  const wt = worktreeId ?? chatLinkCtx?.contextId ?? activeContext;
  const findMarks = useFindMarks();
  const findInAll = findMarks?.scope === "all";
  const omitted = rel.find((d) => omittedDiffBytes(d) !== null);
  const omittedBytes = omitted ? omittedDiffBytes(omitted) : null;
  const hasBody = c.kind !== "binary" && (rel.length > 0 || c.showFailedNote);
  const locations = useMemo(() => tool.locations?.map((l) => ({ ...l, path: relativize(l.path, cwd) })), [tool.locations, cwd]);
  const placed = useMemo(() => placeDiffs(rel, locations), [rel, locations]);
  const firstChanged = useMemo(() => firstChangedLine(placed), [placed]);
  const digits = useMemo(() => gutterDigits(placed), [placed]);

  // D3: a Find term that appears only in this block's name or diff text opens a
  // folded block through the row key (Decision 14 / CUJ-4), so the match is visible.
  const findTermsKey = findInAll && findMarks ? findMarks.terms.join("\0") : "";
  const findHitsBlock = useMemo(() => {
    if (!findTermsKey) return false;
    const terms = findTermsKey.split("\0");
    if (locate(c.name, terms).length > 0 || locate(fullPath, terms).length > 0) return true;
    return rel.some((d) => omittedDiffBytes(d) === null && (locate(d.newText, terms).length > 0 || (d.oldText ? locate(d.oldText, terms).length > 0 : false)));
  }, [findTermsKey, c.name, fullPath, rel]);
  useEffect(() => {
    if (findHitsBlock && hasBody) setOpen(true);
  }, [findHitsBlock, hasBody, setOpen]);
  const limit = long && !showAll ? SHOWN_LINES : undefined;

  let remaining = limit ?? Number.POSITIVE_INFINITY;
  const parts = placed.map((diff, i) => {
    const prev = i > 0 ? rel[i - 1] : undefined;
    const gap = prev ? gapBetween(prev, rel[i]!) : 0;
    const omit = omittedDiffBytes(diff);
    const rows = diffRowCount(diff);
    const shown = remaining > 0;
    remaining -= rows;
    if (!shown) return null;
    return (
      <Fragment key={`${diff.path}-${i}`}>
        {gap !== 0 ? <div className="file-edit__gap">{gapText(gap)}</div> : null}
        {omit !== null ? (
          <div className="file-edit__note">{`Diff too large to display, ${Math.max(1, Math.round(omit / 1024))} KB`}</div>
        ) : (
          <DiffView
            oldText={diff.oldText ?? ""}
            newText={diff.newText}
            oldStart={diff.oldStart}
            newStart={diff.newStart}
            filePath={diff.path}
            showHunkHeaders={false}
            {...(Number.isFinite(remaining + rows) && limit !== undefined ? { maxRows: Math.max(0, remaining + rows) } : {})}
          />
        )}
      </Fragment>
    );
  });

  const classes = ["file-edit", `file-edit--${c.kind}`, open ? "file-edit--open" : "", long ? "file-edit--long" : ""].filter(Boolean).join(" ");
  const name = findInAll ? <FindText text={c.name} keyPrefix={`t:${tool.id}/path`} /> : c.name;
  // The tool's RAW path: the daemon resolves it against the session cwd (a relativized path would be
  // wrong when the cwd is a subfolder of the root).
  const rawPath = diffs[0]?.path ?? tool.locations?.[0]?.path ?? "";
  const canOpenFile = !!wt && !!rawPath && c.kind !== "delete";
  const openFile = () => {
    if (!wt) return;
    // The chat's own link context wins: a Vibe chat passes its Vibe id as `worktreeId`.
    const linkScope = chatLinkCtx && chatLinkCtx.contextId === wt ? chatLinkCtx.scope : undefined;
    const scope: FileScope =
      linkScope ?? (isVibeContext(wt) ? "vibe" : worktreeId || activeIsWorktree ? "worktree" : "project");
    const ctx: LinkContext = {
      api: chatLinkCtx?.api ?? api,
      contextId: wt,
      scope,
      ...(chatLinkCtx?.sessionId ? { sessionId: chatLinkCtx.sessionId } : {}),
      ...(cwd ? { cwd } : {}),
    };
    dispatchLink({ kind: "file", path: rawPath, line: firstChanged }, ctx);
  };
  const hasCounts = c.added !== undefined || c.removed !== undefined;
  return (
    <div className={classes} data-find-anchor={`t:${tool.id}`}>
      <div className={`file-edit__header-row${hasBody ? "" : " file-edit__header-row--static"}`}>
        <button
          type="button"
          className="file-edit__header"
          aria-expanded={hasBody ? open : undefined}
          title={fullPath}
          disabled={!hasBody}
          onClick={() => hasBody && setOpen((v) => !v)}
        >
          {/* The same chevron as a run row's, in the same column: the bar IS the row. */}
          <span className={`chat-tool-entry__caret file-edit__caret${hasBody ? "" : " chat-tool-entry__caret--spacer"}`} aria-hidden>
            {hasBody ? (open ? "▾" : "▸") : null}
          </span>
          <span className={`file-edit__verb file-edit__verb--${c.kind}`}>{VERB[c.kind] ?? "Edited"}</span>
          <span className="file-edit__icon" aria-hidden>
            {c.kind === "failed" ? <AlertTriangle size={14} /> : <FileText size={14} />}
          </span>
          <span className={`file-edit__name${c.kind === "delete" ? " file-edit__name--struck" : ""}`} title={fullPath}>
            {c.kind === "rename" && c.oldName ? <span className="file-edit__old-name">{`${c.oldName} → `}</span> : null}
            <span className="file-edit__new-name">{name}</span>
          </span>
          {c.dir ? <span className="file-edit__dir" dir="rtl"><bdi>{c.dir}</bdi></span> : <span className="file-edit__dir" />}
          {c.kind === "binary" ? <span className="file-edit__tag file-edit__tag--binary">Binary file</span> : null}
          {running ? (
            <span className="chat-spinner file-edit__running" aria-label="running" />
          ) : hasCounts ? (
            <span className="file-edit__counts">
              {c.added ? <span className="file-edit__added">+{c.added}</span> : null}
              {c.removed ? <span className="file-edit__removed">−{c.removed}</span> : null}
            </span>
          ) : null}
          {canOpenFile ? <span className="file-edit__open-slot" aria-hidden /> : null}
        </button>
        {canOpenFile ? (
          <button
            type="button"
            className="file-edit__open-file"
            aria-label={`Open file ${fullPath || rawPath}`}
            title="Open file"
            onClick={openFile}
          >
            <ExternalLink size={14} aria-hidden />
          </button>
        ) : null}
      </div>
      {open && hasBody ? (
        <div className="file-edit__body" style={{ "--file-edit-digits": digits } as CSSProperties}>
          {c.showFailedNote ? (
            <div className="file-edit__note">The file was not changed</div>
          ) : (
            // ONE scroller for every hunk of the file: one tab stop, one label, one fade.
            <ScrollRegion label={`Diff of ${c.name}`} className="scroll-region--diff">
              {parts}
            </ScrollRegion>
          )}
          {long && !c.collapsedByDefault && !showAll && omittedBytes === null ? (
            // Inside the block: the diff fades into this row and a text button sits on it.
            <div className="file-edit__more-row">
              <button type="button" className="file-edit__show-more" onClick={() => setShowAll(true)}>
                <span>{`Show ${c.lineCount - SHOWN_LINES} more lines`}</span>
                <ChevronDown size={13} aria-hidden />
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
