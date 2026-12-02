import { useMemo, useState } from "react";
import { extractToolDiffs, isToolPending, type ToolCallEntry } from "../toolFormat";
import { useRowOpen } from "../rowUiState";
import { FileEditBlock } from "./FileEditBlock";
import { groupDiffsByPath, MAX_GROUP_FILES } from "./editBlockModel";
import "./diff.css";

export interface FileEditGroupProps {
  /** Consecutive file-edit tools of one run (see `isFileEditTool`). */
  tools: ToolCallEntry[];
  live?: boolean;
  cwd?: string;
  worktreeId?: string | null;
}

interface BlockSpec {
  tool: ToolCallEntry;
  diffs: ReturnType<typeof extractToolDiffs> & object;
  index: number;
  failed: boolean;
}

export function FileEditGroup({ tools, live, cwd, worktreeId }: FileEditGroupProps) {
  const blocks = useMemo<BlockSpec[]>(() => {
    const out: BlockSpec[] = [];
    for (const tool of tools) {
      const failed = tool.status === "failed" || !!tool.result?.isError;
      const diffs = extractToolDiffs(tool) ?? [];
      const groups = diffs.length > 0 ? groupDiffsByPath(diffs) : [[]];
      groups.forEach((g, index) => out.push({ tool, diffs: g, index, failed }));
    }
    return out;
  }, [tools]);

  const [openAll, setOpenAll] = useRowOpen(`edits:${tools[0]?.id ?? ""}`, true);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const single = blocks.length === 1;
  const total = blocks.length;
  const ok = blocks.filter((b) => !b.failed).length;
  const label = ok < total ? `Edited ${ok} of ${total} files` : `Edited ${total} files`;
  const shown = showAllFiles ? blocks : blocks.slice(0, MAX_GROUP_FILES);

  const render = (b: BlockSpec) => (
    <FileEditBlock
      key={`${b.tool.id}#${b.index}`}
      tool={b.tool}
      diffs={b.diffs}
      index={b.index}
      defaultOpen
      running={!!live && b.index === 0 && isToolPending(b.tool)}
      {...(cwd !== undefined ? { cwd } : {})}
      {...(worktreeId !== undefined ? { worktreeId } : {})}
    />
  );

  if (single) return <div className="file-edit-group file-edit-group--single">{render(blocks[0]!)}</div>;
  return (
    <div className="file-edit-group">
      <button type="button" className="file-edit-group__header" aria-expanded={openAll} onClick={() => setOpenAll((v) => !v)}>
        <span aria-hidden>{openAll ? "▾" : "▸"}</span>
        <span>{label}</span>
      </button>
      {openAll ? (
        <div className="file-edit-group__list">
          {shown.map((b) => render(b))}
          {!showAllFiles && blocks.length > MAX_GROUP_FILES ? (
            <button type="button" className="file-edit__more" onClick={() => setShowAllFiles(true)}>
              {`Show ${blocks.length - MAX_GROUP_FILES} more files`}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
