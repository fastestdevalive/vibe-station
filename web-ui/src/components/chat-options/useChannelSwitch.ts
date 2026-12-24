import { useCallback, useEffect, useMemo } from "react";
import type { ApiInstance } from "@/api";
import type { Mode, Session } from "@/api/types";
import type { ChannelToggleDirection } from "@/components/chat/ChannelToggleButton";
import { useSupportedClis } from "@/hooks/useSupportedClis";
import { sessionCli } from "@/lib/accounts";
import { cliDisplayName } from "@/lib/cliNames";
import { isSessionModeMissing } from "@/lib/modeIcon";
import { isNeedsApproval } from "@/lib/worktreeStatus";
import { ensureLoaded, retainSubscription, useModesStore } from "@/store/modesStore";

/** Props handed to `ChannelToggleButton` (the logic is unchanged; only its trigger moved into the menu). */
export interface ChannelSwitchToggleProps {
  direction: ChannelToggleDirection;
  needsMode: boolean;
  importsHistory: boolean;
  filterMode: (m: Mode) => boolean;
  confirmBlocked: boolean;
  blockedMessage?: string;
  warning?: string;
}

export interface ChannelSwitch {
  /** The menu row's label ("Switch to Terminal" / "Switch to Rich Chat"). */
  label: string;
  /** Why the row is off (shown on screen under it), or null when it can be used. */
  disabledReason: string | null;
  /** Short form of the reason, shown at the row's right end instead ("after this turn"). */
  meta?: string;
  toggleProps: ChannelSwitchToggleProps;
}

interface Inputs {
  api: ApiInstance;
  session: Session | null;
  /** Live lifecycle (`sessionStates[id] ?? session.state`). */
  state: string | undefined;
  online: boolean;
  /** The session is an earlier (superseded) one the user is only looking at. */
  viewingEarlier: boolean;
  /** THE pane's own turn/queue state (Rich Chat only): a running turn, or queued / being-edited turns. */
  paneBusy?: PaneBusy;
}

export interface PaneBusy {
  /** A turn is running in this pane. */
  turn: boolean;
  /** Queued + being-edited + optimistic-queued tray rows. */
  queued: number;
}

/**
 * The Terminal <-> Rich Chat switch, derived for the Chat options menu from the same facts the old pane buttons used
 * (`StatusBar` json->terminal, `ChatOptionsButton` terminal->json): channel, the CLI's capabilities
 * (`supportsJson`, `importsNativeHistory`, `supportsJsonToTerminalResume`) and the session's mode. Null when the
 * session is not an agent (no switch exists).
 */
export function useChannelSwitch({ api, session, state, online, viewingEarlier, paneBusy }: Inputs): ChannelSwitch | null {
  const modes = useModesStore((s) => s.modes);
  const modesLoaded = useModesStore((s) => s.loaded);
  const isAgent = session?.type === "agent";
  const channel = session?.channel ?? "tmux";

  useEffect(() => {
    if (!isAgent) return undefined;
    void ensureLoaded(api);
    return retainSubscription(api);
  }, [api, isAgent]);

  const { clis } = useSupportedClis(api, isAgent);
  const filterMode = useCallback(
    (m: Mode) => clis?.find((c) => c.id === m.cli)?.supportsJson ?? true,
    [clis],
  );

  return useMemo(() => {
    if (!session || !isAgent) return null;
    const cliId = sessionCli(session, modes);
    const cap = cliId ? clis?.find((c) => c.id === cliId) : undefined;
    const base = { filterMode, confirmBlocked: false } as const;

    if (channel === "json") {
      const pendingApproval = (session.pendingApprovals ?? 0) > 0;
      const busy =
        state === "working" || !!paneBusy?.turn || (paneBusy?.queued ?? 0) > 0 || pendingApproval;
      const warnings = [
        cap?.supportsJsonToTerminalResume === false
          ? `⚠ ${cliDisplayName(cliId ?? "")} can't resume in the terminal — this switch starts a FRESH terminal conversation instead of continuing this one. Your Rich Chat history stays intact and untouched.`
          : null,
        cap?.importsNativeHistory === false
          ? `⚠ ${cliDisplayName(cliId ?? "")} can't read its terminal history yet — anything you do in the terminal won't appear back in Rich Chat, though the agent still remembers it.`
          : null,
      ].filter((w): w is string => w !== null);
      return {
        label: "Switch to terminal",
        ...(online && !viewingEarlier && busy && !pendingApproval ? { meta: "after this turn" } : {}),
        disabledReason: !online
          ? "You are offline."
          : viewingEarlier
            ? "Not available for an earlier session."
            : busy
              ? pendingApproval
                ? "Answer or stop the approval first."
                : "Wait for the turn and the queue to finish."
              : null,
        toggleProps: {
          ...base,
          direction: "toTerminal",
          needsMode: false,
          importsHistory: cap?.importsNativeHistory !== false,
          confirmBlocked: busy,
          blockedMessage:
            "The session just went busy — wait for it to finish (or clear the queue) before switching.",
          ...(warnings.length > 0 ? { warning: warnings.join("\n\n") } : {}),
        },
      };
    }

    const modeMissing = isSessionModeMissing(session, modes);
    // An agent with "No mode" (or a deleted mode) still knows its CLI when `session.cli` is set,
    // and the daemon accepts the Rich Chat switch without a mode in that case.
    const needsMode = modeMissing && !session.cli;
    const importsHistory = needsMode || (cap?.importsNativeHistory ?? true);
    const awaitingApproval =
      state !== undefined && isNeedsApproval(state as Session["state"], session.pendingApprovals, session.stateReason);
    return {
      label: "Switch to Rich Chat",
      disabledReason: !online
        ? "You are offline."
        : viewingEarlier
          ? "Not available for an earlier session."
          : awaitingApproval
            ? "Waiting for approval in the terminal."
            : !modesLoaded || !clis
              ? "Loading agent details…"
              : !needsMode && cap?.supportsJson === false
                ? "This agent has no Rich Chat."
                : null,
      toggleProps: {
        ...base,
        direction: "toJson",
        needsMode,
        importsHistory,
        confirmBlocked: awaitingApproval,
        ...(awaitingApproval
          ? { blockedMessage: "Waiting for approval in the terminal." }
          : {}),
        ...(!needsMode && !importsHistory
          ? { warning: "⚠ your terminal turns won't be imported into Rich Chat yet — the agent still remembers them." }
          : {}),
      },
    };
  }, [session, isAgent, channel, modes, modesLoaded, clis, filterMode, state, online, viewingEarlier, paneBusy?.turn, paneBusy?.queued]);
}
