/**
 * Comments of one device tab: the scope they belong to, the tab's list and "Comment" switch. Each cell holds its
 * device's surface and its threads (the shared kit's `useSurfaceComments`); this puts them together for the list.
 */
import { useMemo, useRef, useState } from "react";
import type { CommentThread, Device } from "@/api/types";
import {
  surfaceName,
  type CommentScope,
  type SurfaceComments,
  type ThreadActions,
  type UnfinishedComment,
} from "@/components/comments/surface";
import { useWorkspaceStore } from "@/hooks/useStore";
import type { BaseRef } from "@/lib/baseLayout";
import { selectDevice, useDeviceUiStore } from "@/store/deviceUiStore";
import type { Frame } from "./commentSurface";
import { placeLabel, spacePlaces } from "@/components/spaces/SpaceTerminalDialog";
import { useServerStore } from "@/hooks/useServerStore";
import { useSpacesStore } from "@/store/spacesStore";

/** What the tab asks of a cell. */
export interface CellComments {
  open(thread: CommentThread): void;
  resume(kept: UnfinishedComment): void;
  /** Closes the box (typed text is kept) and goes back to the live picture. */
  abandon(): void;
}

/** Frozen frames of comments left half-written (by thread id), while the app is open. */
export const keptFrames = new Map<string, Frame>();

/**
 * The tab's checkout; none in a Vibe. A Space holds several: the one picked when "Comment" was turned on, else the one
 * the user is in.
 */
function useCommentScopeOfTab(base: BaseRef | undefined) {
  const worktreeId = useWorkspaceStore((s) => s.activeWorktreeId);
  const projectId = useWorkspaceStore((s) => s.activeDirectContextId);
  const space = useSpacesStore((s) => (base?.kind === "space" ? s.spaces.find((x) => x.id === base.id) : undefined));
  const sessions = useServerStore((s) => s.sessions);
  const [picked, setPicked] = useState<CommentScope | null>(null);
  /** The checkout of a thread asked for elsewhere (a chat card); it holds until the user picks one. */
  const asked = useDeviceUiStore((s) => s.askedScope);
  const pick = (next: CommentScope) => {
    useDeviceUiStore.setState({ askedScope: null });
    setPicked(next);
  };
  const places = useMemo(() => {
    const all = space ? spacePlaces(space, sessions) : [];
    const checkouts = new Map(all.map((p) => [`${p.baseKind}:${p.baseId}`, p] as const));
    return [...checkouts.values()].map((p) => ({
      scopeKind: p.baseKind,
      scopeId: p.baseId,
      label: placeLabel({ ...p, dir: "" }),
    }));
  }, [space, sessions]);

  const current = worktreeId ?? projectId;
  const inSpace =
    places.find((p) => p.scopeId === asked?.scopeId) ??
    places.find((p) => p.scopeId === picked?.scopeId) ?? places.find((p) => p.scopeId === current) ?? places[0];
  let kind: CommentScope["scopeKind"] | undefined;
  let id: string | undefined;
  if (base?.kind === "space") [kind, id] = [inSpace?.scopeKind, inSpace?.scopeId];
  else if (base?.kind === "worktree" || base?.kind === "project") [kind, id] = [base.kind, base.id];
  else if (base?.kind !== "vibe") [kind, id] = worktreeId ? ["worktree", worktreeId] : ["project", projectId ?? undefined];
  const scope = useMemo<CommentScope | null>(() => (kind && id ? { scopeKind: kind, scopeId: id } : null), [kind, id]);
  return { scope, places: base?.kind === "space" ? places : [], pick };
}

export function useDeviceComments(
  base: BaseRef | undefined,
  devices: Device[],
  /** Where the "which checkout" menu opens. */
  menuAt: () => { x: number; y: number },
) {
  const { scope, places, pick } = useCommentScopeOfTab(base);
  /** What each cell has for its device. */
  const [held, setHeld] = useState<Record<string, CellThreads>>({});
  const mine = devices.flatMap((d) => held[d.id] ?? []);
  const threads = mine.flatMap((h) => h.threads).sort((a, b) => a.number - b.number);
  const notFinished = mine.flatMap((h) => h.unfinished.items);
  const [active, setActive] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  /** The open thread and the cell it is open in; `writing` = the cell with a new comment's box. */
  const [open, setOpen] = useState<{ deviceId: string; threadId: string } | null>(null);
  const [writing, setWriting] = useState<string | null>(null);
  const cells = useRef(new Map<string, CellComments>());

  /** One box in the tab: opening one in a cell closes the others'. */
  const others = (deviceId: string) => cells.current.forEach((cell, id) => id !== deviceId && cell.abandon());

  const select = (thread: CommentThread) => {
    others(thread.key);
    selectDevice(thread.key);
    cells.current.get(thread.key)?.open(thread);
  };

  const resume = (kept: UnfinishedComment) => {
    if (kept.target.kind !== "device") return;
    const { key } = kept.target;
    others(key);
    selectDevice(key);
    setActive(true);
    cells.current.get(key)?.resume(kept);
  };
  const discard = (id: string) => {
    keptFrames.delete(id);
    mine[0]?.unfinished.discard(id);
  };

  const toggle = (on: boolean) => {
    // A Space has several checkouts: ask where these comments go before picking starts.
    if (on && places.length > 1) {
      const items = places.map((p) => ({
        label: p.label,
        onSelect: () => {
          pick(p);
          setActive(true);
        },
      }));
      const at = menuAt();
      useDeviceUiStore.setState({
        subMenu: { ...at, label: "Comment in", items: [{ label: "Comment in", caption: true }, ...items] },
      });
      return;
    }
    setActive(on);
    if (!on) cells.current.forEach((cell) => cell.abandon());
  };

  return {
    scope,
    threads,
    active,
    toggle,
    listOpen,
    setListOpen,
    showResolved,
    setShowResolved,
    open,
    setOpen,
    writing,
    setWriting,
    select,
    others,
    register(deviceId: string, cell: CellComments) {
      cells.current.set(deviceId, cell);
      return () => void (cells.current.get(deviceId) === cell && cells.current.delete(deviceId));
    },
    /** A cell's threads for the list; returns the removal. */
    hold(deviceId: string, of: CellThreads) {
      setHeld((all) => ({ ...all, [deviceId]: of }));
      return () =>
        setHeld((all) => Object.fromEntries(Object.entries(all).filter(([id]) => id !== deviceId)));
    },
    missingIds: new Set(mine.flatMap((h) => h.missing)),
    // Every cell's actions do the same; the cell reports a failure.
    actions: mine[0]?.actions ?? NO_ACTIONS,
    nameOf: (t: CommentThread) => surfaceName(t) ?? t.key,
    notFinished,
    resume,
    discard,
  };
}

export type DeviceComments = ReturnType<typeof useDeviceComments>;

type CellThreads = Pick<SurfaceComments, "threads" | "actions" | "unfinished"> & { missing: string[] };

const NO_ACTIONS: ThreadActions = { resolve() {}, reopen() {}, putDraft: async () => {}, deleteDraft() {} };
