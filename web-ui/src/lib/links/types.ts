import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";

export interface LinkContext {
  api: ApiInstance | null;
  /** Worktree id, or project id for a direct session (ChatPane contextId). null = no file context. */
  contextId: string | null;
  scope: FileScope;
  /** Originating session (focus navigation target). */
  sessionId?: string;
  /** Session cwd (absolute) — chat only. */
  cwd?: string;
  /** Root-relative dir of the previewed .md file — preview/diff only. */
  fileDir?: string | null;
  /** Show a bare session/worktree/project id as its name. Chat prose only: tool output and files keep their exact text. */
  entityNames?: boolean;
}

export type FileTarget = {
  kind: "file";
  path: string;
  line?: number;
  col?: number;
  /** Inclusive range end; only set when greater than `line`. */
  endLine?: number;
  worktreeId?: string;
};

/** Things with a page of their own that text can refer to by id. */
export type EntityKind = "session" | "worktree" | "project";

export type LinkTarget =
  | FileTarget
  | { kind: "session"; id: string } // an agent/terminal session id (shown only when known to the server store)
  | { kind: "worktree"; id: string }
  | { kind: "project"; id: string }
  | { kind: "commit"; sha: string } // shown as a link only after the daemon confirms it (refStore)
  | { kind: "forge-ref"; number: number } // `#123` on a repo with a known GitHub/GitLab remote
  | { kind: "external"; url: string } // http(s) public hosts (normalised by new URL().href)
  | { kind: "local-dev-url"; url: string } // loopback / private / .local hosts (ORIGINAL host, never rewritten here)
  | { kind: "system-scheme"; url: string } // mailto:, tel:
  | { kind: "anchor"; id: string } // #fragment in the same message/document
  | { kind: "blocked"; reason: string }; // javascript:, data:, control chars, unknown scheme
