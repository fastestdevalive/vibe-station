import type {
  CreateDirectSessionBody,
  CreateSessionBody,
  Mode,
  Session,
} from "@/api/types";

/**
 * Natural-language voice commands (VST-VOICE end-to-end test path).
 *
 * Speech transcripts land in the composer via `useVoiceDraft`'s append
 * callback. This module is the single owner that interprets a transcript as
 * either plain dictation, a skill invocation (`"use skill sdlc"` → `/sdlc`),
 * or an agent-creation request (`"create a muse ember agent"`). The composer
 * applies the normalized text; agent creation itself goes through
 * {@link startVoiceAgent}.
 */

export type VoiceCommand =
  | { kind: "dictation"; text: string }
  | { kind: "skill"; skill: string; text: string }
  | { kind: "create-agent"; hints: string[]; text: string };

/** Minimal structural API surface `startVoiceAgent` needs (a subset of `ApiInstance`). */
export interface VoiceAgentApi {
  listModes(): Promise<Mode[]>;
  listSessions(worktreeId?: string): Promise<Session[]>;
  createSession(body: CreateSessionBody): Promise<Session>;
  createDirectSession(body: CreateDirectSessionBody): Promise<Session>;
}

export type VoiceAgentResult =
  | { ok: true; session: Session; mode: Mode }
  | { ok: false; reason: string };

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "new",
  "please",
  "me",
  "my",
  "up",
  "agent",
  "agents",
  "session",
  "sessions",
]);

const AGENT_VERBS = new Set([
  "create",
  "start",
  "spin",
  "launch",
  "make",
  "open",
]);

function cleanTranscript(raw: string): string {
  return raw.trim().replace(/[.!?…]+$/u, "").replace(/\s+/g, " ").trim();
}

/** `"use skill sdlc"`, `"use the sdlc skill"`, `"slash sdlc"` → `/sdlc`. Null when not a skill invocation. */
function parseSkillInvocation(cleaned: string): string | null {
  const patterns = [
    /^(?:please\s+)?use\s+(?:the\s+)?skill\s+([a-z0-9][a-z0-9_-]*)\s*$/i,
    /^(?:please\s+)?use\s+(?:the\s+)?([a-z0-9][a-z0-9_-]*)\s+skill\s*$/i,
    /^(?:please\s+)?(?:slash|run|invoke)(?:\s+skill|\s+command)?\s+([a-z0-9][a-z0-9_-]*)\s*$/i,
  ];
  for (const pattern of patterns) {
    const match = cleaned.match(pattern);
    if (match?.[1]) return match[1].toLowerCase();
  }
  return null;
}

/**
 * `"create a muse ember agent"`, `"agent create ember muse"`, `"start an
 * ember agent"` → hint words `["muse", "ember"]`. Null unless the text names
 * an agent AND carries a creation verb, so plain dictation mentioning agents
 * ("the agent failed") passes through untouched.
 */
function parseAgentHints(cleaned: string): string[] | null {
  const lowered = cleaned.toLowerCase();
  if (!/\bagents?\b/.test(lowered)) return null;
  const hasVerb = /\b(create|start|spin(?:\s+up)?|launch|make|open)\b/.test(lowered);
  const agentFirst = /^\s*(?:please\s+)?agents?\s+(?:create|start|launch|spin|make|open)\b/.test(lowered);
  if (!hasVerb && !agentFirst) return null;
  if (!hasVerb) return null;
  const hints = lowered
    .split(/[\s,]+/)
    .map((word) => word.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""))
    .filter((word) => word.length > 0 && !STOPWORDS.has(word) && !AGENT_VERBS.has(word));
  return hints;
}

export function interpretVoiceTranscript(raw: string): VoiceCommand {
  const cleaned = cleanTranscript(raw);
  if (!cleaned) return { kind: "dictation", text: raw };
  const skill = parseSkillInvocation(cleaned);
  if (skill) return { kind: "skill", skill, text: `/${skill}` };
  const hints = parseAgentHints(cleaned);
  if (hints) {
    const noun = hints.length > 0 ? ` ${hints.join(" ")}` : "";
    return { kind: "create-agent", hints, text: `Create${noun} agent` };
  }
  return { kind: "dictation", text: raw };
}

function scoreMode(mode: Pick<Mode, "cli" | "name">, hints: string[]): number {
  const cli = mode.cli.toLowerCase();
  const name = mode.name.toLowerCase();
  let score = 0;
  for (const hint of hints) {
    if (hint === cli) score += 2;
    else if (cli.includes(hint) || hint.includes(cli)) score += 1;
    if (name.includes(hint)) score += 2;
  }
  return score;
}

/**
 * Pick the mode the hint words point at (`"muse"` matches `cli`, `"ember"`
 * matches a mode name containing it). No hints → the first mode (a bare
 * "create an agent" still starts something). Hints that match nothing →
 * null, so the caller reports instead of starting the wrong agent.
 */
export function resolveVoiceAgentMode<
  T extends Pick<Mode, "id" | "name" | "cli">,
>(modes: T[], hints: string[]): T | null {
  if (modes.length === 0) return null;
  if (hints.length === 0) return modes[0] ?? null;
  let best: T | null = null;
  let bestScore = 0;
  for (const mode of modes) {
    const score = scoreMode(mode, hints);
    if (score > bestScore) {
      bestScore = score;
      best = mode;
    }
  }
  return best;
}

export function describeVoiceCommand(command: VoiceCommand): string {
  if (command.kind === "skill") return `/${command.skill}`;
  if (command.kind === "create-agent") {
    return command.hints.length > 0 ? `${command.hints.join(" ")} agent` : "agent";
  }
  return command.text;
}

/**
 * Start the agent a `create-agent` command asks for: resolve the hint words
 * against `listModes()`, then create in the current session's scope
 * (worktree session when the speaker lives in a worktree, direct session
 * otherwise). Pure result — the caller renders the note.
 */
export async function startVoiceAgent(
  api: VoiceAgentApi,
  sessionId: string,
  command: Extract<VoiceCommand, { kind: "create-agent" }>,
): Promise<VoiceAgentResult> {
  let modes: Mode[];
  try {
    modes = await api.listModes();
  } catch {
    return { ok: false, reason: "could not list modes" };
  }
  const mode = resolveVoiceAgentMode(modes, command.hints);
  if (!mode) {
    return {
      ok: false,
      reason:
        command.hints.length > 0
          ? `no mode matches "${command.hints.join(" ")}"`
          : "no modes available",
    };
  }
  let sessions: Session[];
  try {
    sessions = await api.listSessions();
  } catch {
    return { ok: false, reason: "could not find the current session" };
  }
  const current = sessions.find((s) => s.id === sessionId);
  if (!current?.projectId) {
    return { ok: false, reason: "could not find the current session" };
  }
  try {
    if (current.worktreeId) {
      const session = await api.createSession({
        worktreeId: current.worktreeId,
        modeId: mode.id,
        type: "agent",
      });
      return { ok: true, session, mode };
    }
    const session = await api.createDirectSession({
      target: "direct",
      projectId: current.projectId,
      type: "agent",
      modeId: mode.id,
    });
    return { ok: true, session, mode };
  } catch {
    return { ok: false, reason: `could not start the ${mode.name} agent` };
  }
}
