/**
 * Shell parsing for spawn commands: which `vst agent create` / `vst worktree create` calls a tool call runs.
 * The lines those commands print are parsed in `spawnedAgents.ts`.
 */
import { summarizeToolInput, type ToolCallEntry } from "./toolFormat";

export interface SpawnCommandKinds {
  agent: boolean;
  worktree: boolean;
}

const SHELL_NAMES = new Set(["bash", "terminal"]);
const COMMAND_KEYS = ["command", "cmd", "CommandLine"];

/** The shell command of an execute/bash tool call, or null for every other tool. */
export function commandOf(tool: ToolCallEntry): string | null {
  if (tool.toolKind !== "execute" && !SHELL_NAMES.has(tool.toolName.toLowerCase())) return null;
  const input = tool.toolInput;
  if (Array.isArray(input)) return input.join(" ");
  if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    for (const key of COMMAND_KEYS) {
      const v = obj[key];
      if (Array.isArray(v)) return v.join(" ");
    }
    if (!COMMAND_KEYS.some((k) => typeof obj[k] === "string")) return tool.toolName;
  }
  return summarizeToolInput(input) || tool.toolName;
}

/** A shell call whose command has not arrived yet (Claude opens a call with input `{}`). */
export function isCommandUnknown(tool: ToolCallEntry): boolean {
  if (tool.toolKind !== "execute" && !SHELL_NAMES.has(tool.toolName.toLowerCase())) return false;
  const input = tool.toolInput;
  return input == null || (typeof input === "object" && Object.keys(input).length === 0);
}

/**
 * Split a command line into simple commands of words. Quoted text stays inside its word; `$(` and `(` open a nested
 * command, and the matching `)` resumes the outer one, inside its quotes.
 */
function shellSegments(command: string): string[][] {
  // Heredoc bodies are data, not commands.
  const text = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, "$3");
  const segments: string[][] = [];
  /** The commands around the one being read. */
  const outer: { words: string[]; word: string; quote: string; inWord: boolean }[] = [];
  let words: string[] = [];
  let word = "";
  let quote = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };
  const open = () => {
    outer.push({ words, word, quote, inWord });
    words = [];
    word = "";
    quote = "";
    inWord = false;
  };
  const close = () => {
    endSegment();
    const frame = outer.pop();
    if (frame) ({ words, word, quote, inWord } = frame);
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && quote !== "'") {
      const next = text[++i];
      if (next && next !== "\n") {
        word += next;
        inWord = true;
      }
      continue;
    }
    if (c === "$" && text[i + 1] === "(" && quote !== "'") {
      open();
      i++;
    } else if (quote) {
      if (c === quote) quote = "";
      else {
        word += c;
        inWord = true;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
      inWord = true;
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === "(") {
      open();
    } else if (c === ")") {
      close();
    } else if (c === "\n" || c === ";" || c === "&" || c === "|" || c === "`") {
      endSegment();
    } else if (c === "#" && !inWord) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else {
      word += c;
      inWord = true;
    }
  }
  // An unclosed `(` still leaves the commands around it to read.
  while (outer.length) close();
  endSegment();
  return segments;
}

const PREFIX_WORDS = new Set(["do", "then", "else", "if", "elif", "while", "until", "{", "!", "time", "exec", "env", "nohup", "command", "nice", "timeout"]);

/** Which `vst … create` commands `command` runs (not merely mentions), or null. */
export function spawnCommandKinds(command: string, depth = 0): SpawnCommandKinds | null {
  const kinds = { agent: false, worktree: false };
  for (const words of shellSegments(command)) {
    let i = 0;
    while (i < words.length) {
      const w = words[i]!;
      // Assignments, wrappers and their numeric / flag arguments.
      if (/^\w+=/.test(w) || PREFIX_WORDS.has(w) || (i > 0 && /^(-\w+|\d+[smh]?)$/.test(w))) i++;
      else break;
    }
    const head = words[i]?.split("/").pop();
    if (depth < 2 && (head === "bash" || head === "sh" || head === "zsh") && /^-\w*c$/.test(words[i + 1] ?? "")) {
      const inner = spawnCommandKinds(words.slice(i + 2).join(" "), depth + 1);
      kinds.agent ||= !!inner?.agent;
      kinds.worktree ||= !!inner?.worktree;
      continue;
    }
    if (head !== "vst" || words[i + 2] !== "create") continue;
    if (words.includes("--help") || words.includes("-h")) continue;
    if (words[i + 1] === "agent") kinds.agent = true;
    else if (words[i + 1] === "worktree") kinds.worktree = true;
  }
  return kinds.agent || kinds.worktree ? kinds : null;
}

/** The spawn kinds of a tool call, or null when it is not a spawn. */
export function spawnKindsOf(tool: ToolCallEntry): SpawnCommandKinds | null {
  const command = commandOf(tool);
  // Cheap reject before tokenizing: this runs over the whole transcript.
  return command && command.includes("create") && command.includes("vst") ? spawnCommandKinds(command) : null;
}
