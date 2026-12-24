/**
 * The composer's model/mode menu. New keys go in `composerProps` (and `Composer`);
 * `ChatPane` swaps its own list for `<Composer {...menu.composerProps}>`.
 */
import { useMemo } from "react";
import type { ModeMenuData, ModelAction } from "@/components/chat/ModelSwitch";
import { usePaneDialogs } from "@/hooks/usePaneDialogs";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";

/** Everything `Composer` needs for the menu: the session actions and the mode/model data. */
export function useModelMenu({
  sessionId,
  predecessorCount,
}: {
  sessionId: string | null | undefined;
  predecessorCount: number;
}): { composerProps: { actions: ModelAction[]; modeMenu?: ModeMenuData } } {
  const session = useServerStore((s) => (sessionId ? s.sessions.find((x) => x.id === sessionId) : undefined));
  return useMemo(() => {
    if (!sessionId) return { composerProps: { actions: [] } };
    const open = (kind: "fresh" | "fresh-summary" | "switch" | "previous") => () =>
      usePaneDialogs.getState().open(sessionId, kind);
    const actions: ModelAction[] = [
      { key: "fresh", label: "Start fresh…", onSelect: open("fresh") },
      { key: "fresh-summary", label: "Start fresh with summary…", onSelect: open("fresh-summary") },
      { key: "switch", label: "Switch provider & mode…", onSelect: open("switch") },
    ];
    if (predecessorCount > 0) {
      actions.push({
        key: "previous",
        label: "Previous sessions",
        hint: String(predecessorCount),
        dividerBefore: true,
        onSelect: open("previous"),
      });
    }
    if (!session) return { composerProps: { actions } };
    const modeMenu: ModeMenuData = {
      name: sessionLabel(session),
      modeId: session.modeId ?? null,
      modelOverride: session.modelOverride ?? null,
      onSwitchHarness: open("switch"),
    };
    return { composerProps: { actions, modeMenu } };
  }, [sessionId, predecessorCount, session]);
}
