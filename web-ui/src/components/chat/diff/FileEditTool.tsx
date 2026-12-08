import { useMemo } from "react";
import { useCompactToolBlocks } from "@/hooks/useCompactToolBlocks";
import { extractToolDiffs, isToolPending, type ToolCallEntry } from "../toolFormat";
import { FileEditBlock } from "./FileEditBlock";
import { groupDiffsByPath } from "./editBlockModel";
import "./diff.css";

export interface FileEditToolProps {
  /** One file-edit tool call (see `isFileEditTool`). */
  tool: ToolCallEntry;
  live?: boolean;
  cwd?: string;
  worktreeId?: string | null;
}

/**
 * The edit blocks of ONE file-edit tool call, rendered as rows of its tool run
 * (ToolRunSummary): one block per (tool, path) unit, in order. The block's own
 * header is the row (chevron, verb, file), so there is no extra title line.
 */
export function FileEditTool({ tool, live, cwd, worktreeId }: FileEditToolProps) {
  const [compactToolBlocks] = useCompactToolBlocks();
  const groups = useMemo(() => {
    const diffs = extractToolDiffs(tool) ?? [];
    return diffs.length > 0 ? groupDiffsByPath(diffs) : [[]];
  }, [tool]);
  return (
    <>
      {groups.map((diffs, index) => (
        <FileEditBlock
          key={`${tool.id}#${index}`}
          tool={tool}
          diffs={diffs}
          index={index}
          defaultOpen={!compactToolBlocks}
          running={!!live && index === 0 && isToolPending(tool)}
          {...(cwd !== undefined ? { cwd } : {})}
          {...(worktreeId !== undefined ? { worktreeId } : {})}
        />
      ))}
    </>
  );
}
