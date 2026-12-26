import { useMemo } from "react";
import type { Session } from "@/api/types";
import { useCommentsListStore } from "@/components/comments/data/useCommentsListStore";
import { spacePlaces } from "@/components/spaces/SpaceTerminalDialog";
import type { BaseRef } from "@/lib/baseLayout";
import type { SpaceContext } from "@/lib/toolsContext";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { useSpacesStore } from "@/store/spacesStore";

/** What a Space's tools pane falls back to on a tab without a checkout; `undefined` outside a Space. */
export function useSpaceContext(base: BaseRef | null | undefined, sessions: Session[]): SpaceContext | undefined {
  const spaceId = base?.kind === "space" ? base.id : null;
  const space = useSpacesStore((s) => (spaceId ? s.spaces.find((x) => x.id === spaceId) : undefined));
  const deviceScope = useDeviceUiStore((s) => s.askedScope ?? s.pickedScope);
  const last = useCommentsListStore((s) => (spaceId ? s.lastSpaceCheckout[spaceId] : undefined)) ?? null;
  const places = useMemo(
    () => (space ? spacePlaces(space, sessions).map((p) => ({ kind: p.baseKind, id: p.baseId })) : []),
    [space, sessions],
  );
  return useMemo(
    () =>
      spaceId
        ? { places, last, deviceScope: deviceScope ? { kind: deviceScope.scopeKind, id: deviceScope.scopeId } : null }
        : undefined,
    [spaceId, places, last, deviceScope],
  );
}
