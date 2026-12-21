import type { MouseEvent } from "react";
import { LinkChip } from "@/components/links/LinkChip";
import { fileTargetHref } from "@/lib/links/classifyLink";
import { lineRangeText } from "@/lib/links/chipKind";
import type { ToolFileTarget } from "@/lib/links/toolPathHints";
import { FindText } from "./find/FindText";
import type { ToolCallEntry } from "./toolFormat";

interface ToolEntryHeaderRowProps {
  tool: ToolCallEntry;
  isBash: boolean;
  hasBody: boolean;
  open: boolean;
  onToggle: () => void;
  /** Basename/dir of a read/edit/write tool's path (null for every other tool). */
  pathParts: { dir: string; name: string } | null;
  /** Set when the path renders as a link chip next to the toggle instead of plain text. */
  fileTarget: ToolFileTarget | null;
  inline: string;
  inlineIsCode: boolean;
  findInAll: boolean;
  verb: string;
  running: boolean;
  isError: boolean;
  done: boolean;
  onOpenFile: (ev: MouseEvent<HTMLAnchorElement>) => void;
}

/** The header row of one tool call: expand toggle (caret, name, inline summary), optional file chip, and the trail (child count + status). */
export function ToolEntryHeaderRow({
  tool,
  isBash,
  hasBody,
  open,
  onToggle,
  pathParts,
  fileTarget,
  inline,
  inlineIsCode,
  findInAll,
  verb,
  running,
  isError,
  done,
  onOpenFile,
}: ToolEntryHeaderRowProps) {
  const childCount =
    tool.children && tool.children.length > 0 ? (
      <span className="chat-tool-entry__child-count">
        {tool.children.length} step{tool.children.length === 1 ? "" : "s"}
      </span>
    ) : null;
  return (
    <div className="chat-tool-entry__header-row">
    <button
      type="button"
      className="chat-tool-entry__header"
      aria-expanded={hasBody ? open : undefined}
      aria-label={pathParts ? `${verb} ${pathParts.name}` : undefined}
      disabled={!hasBody}
      onClick={onToggle}
    >
      {hasBody ? (
        <span className="chat-tool-entry__caret" aria-hidden>
          {open ? "▾" : "▸"}
        </span>
      ) : (
        <span className="chat-tool-entry__caret chat-tool-entry__caret--spacer" aria-hidden />
      )}
      <span className="chat-tool-entry__name">
        {isBash ? (
          "Ran"
        ) : findInAll ? (
          <FindText text={tool.toolName} keyPrefix={`t:${tool.id}/name`} />
        ) : (
          tool.toolName
        )}
      </span>
      {pathParts && !fileTarget ? (
        <span className="chat-tool-entry__inline chat-tool-entry__inline--path">
          {findInAll ? (
            <FindText text={pathParts.name} keyPrefix={`t:${tool.id}/path`} />
          ) : (
            pathParts.name
          )}
        </span>
      ) : !pathParts && inline ? (
        inlineIsCode ? (
          <code className="chat-tool-entry__inline chat-tool-entry__inline--code">{inline}</code>
        ) : (
          <span className="chat-tool-entry__inline">{inline}</span>
        )
      ) : null}
    </button>
    {pathParts && fileTarget ? (
      <LinkChip
        kind="file"
        className="chat-tool-entry__file md-path-link"
        href={fileTargetHref(fileTarget)}
        title={`${fileTarget.path}${lineRangeText(fileTarget)}`}
        fileName={pathParts.name}
        onClick={onOpenFile}
      >
        <span className="link-chip__name">
          {findInAll ? <FindText text={pathParts.name} keyPrefix={`t:${tool.id}/path`} /> : pathParts.name}
        </span>
      </LinkChip>
    ) : null}
    <span className="chat-tool-entry__trail">
      {childCount}
      <span className="chat-tool-entry__status">
        {running ? (
          <span className="chat-spinner" aria-label="running" />
        ) : isError ? (
          <>
            <span className="chat-tool-entry__done" aria-hidden>
              ⚠
            </span>
            <span className="chat-tool-entry__sr">failed</span>
          </>
        ) : done ? (
          <span className="chat-tool-entry__done" aria-hidden>
            ✓
          </span>
        ) : null}
      </span>
    </span>
    </div>
  );
}
