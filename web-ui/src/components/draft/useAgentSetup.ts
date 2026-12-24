/**
 * Harness · Model · Mode of a composer: one owner of the three values and of what they default to.
 *
 * Precedence: a saved draft / prefill (or the user's pick) > the Vibe's "New chats start on" (or the parent of a
 * subagent) > what the last successful start used > the server's `lastModeId` > the first mode > the first CLI.
 * Defaults are derived on every render, never written into state, so a list that loads late cannot overwrite a
 * restored or picked value.
 */
import { useMemo, useState } from "react";
import type { Mode } from "@/api/types";

export interface AgentSetup {
  /** "" = not known yet. */
  cli: string;
  /** "" = the mode's / CLI's own default. */
  model: string;
  /** "" = No mode. */
  modeId: string;
}

export const LAST_SETUP_KEY = "vst-last-agent-setup";

/** What the last successful start used (client-only). */
export function readLastSetup(): AgentSetup | null {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_SETUP_KEY) ?? "null") as Partial<AgentSetup> | null;
    if (!v || (!v.cli && !v.modeId)) return null;
    return { cli: v.cli ?? "", model: v.model ?? "", modeId: v.modeId ?? "" };
  } catch {
    return null;
  }
}

export function rememberAgentSetup(setup: AgentSetup): void {
  if (!setup.cli && !setup.modeId) return;
  try {
    localStorage.setItem(
      LAST_SETUP_KEY,
      JSON.stringify({ cli: setup.cli, model: setup.model, modeId: setup.modeId || null }),
    );
  } catch {
    /* private mode: nothing to remember */
  }
}

interface DefaultInput {
  preferred?: AgentSetup | null;
  last?: AgentSetup | null;
  lastModeId?: string | undefined;
  modes: Mode[];
  cliIds: string[];
}

export function resolveDefaultSetup({ preferred, last, lastModeId, modes, cliIds }: DefaultInput): AgentSetup {
  const known = (cli: string) => cliIds.length === 0 || cliIds.includes(cli);
  const usable = (id: string | undefined) => modes.find((m) => m.id === id && known(m.cli));
  if (preferred?.cli || preferred?.modeId) {
    const mode = usable(preferred.modeId);
    if (mode) return { cli: mode.cli, model: preferred.model, modeId: mode.id };
    // The preferred mode is gone: its CLI stays, its model does too when it was not the mode's.
    if (preferred.cli) return { cli: preferred.cli, model: preferred.model, modeId: "" };
  }
  if (last) {
    if (last.modeId) {
      const mode = usable(last.modeId);
      if (mode) return { cli: mode.cli, model: last.model, modeId: mode.id };
    } else if (cliIds.includes(last.cli)) {
      return { cli: last.cli, model: last.model, modeId: "" };
    }
  }
  const mode = usable(lastModeId) ?? modes.find((m) => known(m.cli));
  if (mode) return { cli: mode.cli, model: "", modeId: mode.id };
  return { cli: cliIds[0] ?? "", model: "", modeId: "" };
}

interface UseAgentSetupOptions {
  /** The draft's saved values or a prefill; they win over every default. */
  saved?: Partial<AgentSetup> | null | undefined;
  preferred?: AgentSetup | null | undefined;
  /** A subagent: exactly the parent's values until the user changes something (no defaults, no memory). */
  inherit?: AgentSetup | null | undefined;
  lastModeId?: string | undefined;
  modes: Mode[];
  cliIds: string[];
  /** Modes, CLIs and settings have loaded. */
  ready: boolean;
}

export function useAgentSetup({ saved, preferred, inherit, lastModeId, modes, cliIds, ready }: UseAgentSetupOptions) {
  const [picked, setPicked] = useState<AgentSetup | null>(() =>
    saved?.cli || saved?.modeId ? { cli: saved.cli ?? "", model: saved.model ?? "", modeId: saved.modeId ?? "" } : null,
  );
  const last = useMemo(readLastSetup, []);

  const stale = ready && !!picked?.modeId && !modes.some((m) => m.id === picked.modeId);
  const value: AgentSetup =
    picked && !stale
      ? picked
      : (inherit ??
        (ready
          ? resolveDefaultSetup({ preferred, last, lastModeId, modes, cliIds })
          : (preferred ?? { cli: "", model: "", modeId: "" })));
  const mode = modes.find((m) => m.id === value.modeId);
  const cli = (mode?.cli ?? value.cli) || (ready ? cliIds[0] : undefined) || undefined;

  return {
    modeId: value.modeId,
    cli,
    /** The explicit model ("" = the mode's or CLI's default): what a start sends. */
    model: value.model,
    /** What the Model control shows. */
    shownModel: value.model || mode?.model || "",
    /** The user (or the saved draft) chose these; false = still following a default. */
    picked: picked !== null,
    current: (): AgentSetup => ({ cli: cli ?? "", model: value.model, modeId: value.modeId }),
    /** A mode brings its CLI and model; "No mode" (null) keeps the CLI and model on screen. */
    pickMode(next: Mode | null) {
      if (next) setPicked({ cli: next.cli, model: "", modeId: next.id });
      else setPicked({ cli: cli ?? "", model: value.model, modeId: "" });
    },
    /** Another harness drops the mode and the model. */
    pickHarness(next: string) {
      if (next !== cli) setPicked({ cli: next, model: "", modeId: "" });
    },
    /** A model keeps the mode. */
    pickModel(model: string) {
      setPicked({ cli: cli ?? "", model, modeId: value.modeId });
    },
  };
}

export type AgentSetupState = ReturnType<typeof useAgentSetup>;
