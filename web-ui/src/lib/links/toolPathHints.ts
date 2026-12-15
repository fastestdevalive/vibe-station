/** Input keys that hold a tool call's file path, first match wins. Keyed by input shape, never by the CLI. */
const PATH_KEYS = ["file_path", "filePath", "path", "TargetFile", "targetFile", "target_file"];

export interface ToolFileTarget {
  path: string;
  line?: number;
  endLine?: number;
}

interface ToolLike {
  toolName: string;
  toolInput?: unknown;
  locations?: { path: string; line?: number }[];
}

const posInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;

/**
 * The RAW file path of a tool call (the daemon resolves it against the cwd), plus its line range if known.
 * The start line is the ACP `locations[0].line` (harness-neutral). Only Claude Code's native `Read`
 * (`{ file_path, offset?, limit? }`: 1-based start line, line count) has a verified raw shape, so only it
 * adds a range end (and a start when the adapter sends none).
 */
export function toolFileTarget(tool: ToolLike): ToolFileTarget | null {
  const input = tool.toolInput != null && typeof tool.toolInput === "object" ? (tool.toolInput as Record<string, unknown>) : {};
  const loc = tool.locations?.[0];
  const path = PATH_KEYS.map((k) => input[k]).find((v): v is string => typeof v === "string" && v !== "") ?? loc?.path;
  if (!path) return null;

  const isRead = tool.toolName.toLowerCase() === "read";
  const offset = isRead ? posInt(input.offset) : undefined;
  const limit = isRead ? posInt(input.limit) : undefined;
  const readStart = offset !== undefined ? Math.max(1, offset) : undefined;
  const line = (loc && typeof loc.line === "number" && loc.line > 0 ? loc.line : undefined) ?? readStart;
  if (line === undefined) return { path };
  const ranged = readStart !== undefined && line === readStart && limit !== undefined && limit > 1;
  return { path, line, ...(ranged ? { endLine: line + limit - 1 } : {}) };
}
