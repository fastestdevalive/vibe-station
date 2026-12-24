/** The Spaces / Vibes / folders / machine half of `useServerSync`: load, reconnect refetch and events. */
import { useEffect } from "react";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { FolderBaseKind, Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { withTimeout } from "@/lib/withTimeout";
import { _baseListTicket, _holdBaseSaves, _holdBaseSavesWhileOffline, _releaseBaseSaves } from "@/store/baseLayoutStore";
import { useFoldersStore } from "@/store/foldersStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";

const BATCH = 6;
const LIST_RETRY_MS = 5000;
/** A hung read must fail, so that the retry can run (and, for spaces, release held layout saves). */
const LIST_TIMEOUT_MS = 20_000;

/** An older daemon has no `/spaces` or `/vibes`: a 404, or the web app's index.html (not JSON) when it serves the UI. */
const isUnsupported = (err: unknown) =>
  (err instanceof ApiError && err.status === 404) || err instanceof SyntaxError;

/** Run a fetch whose failure (old daemon, partial test api) just leaves the store as it is. */
function quietly(run: () => Promise<void>): Promise<void> {
  return Promise.resolve().then(run).catch(() => {});
}

/**
 * One daemon list that events keep current (spaces, Vibes). A read replaces the list, so the events that land while it
 * is in flight are applied again on top of it. A failed read is retried.
 */
function listSync<T>(read: () => Promise<T[]>, replace: (items: T[], ticket: number) => void, connection: () => number) {
  let live = true;
  /** The connection the running read belongs to: a newer one reads at once instead of waiting for it. */
  let reading: number | null = null;
  let missed: (() => void)[] = [];
  let retry: ReturnType<typeof setTimeout> | undefined;
  function load(): void {
    const ticket = connection();
    if (reading === ticket) return;
    reading = ticket;
    missed = [];
    clearTimeout(retry);
    void Promise.resolve()
      .then(() => withTimeout(read(), LIST_TIMEOUT_MS, "list load"))
      .then((items) => {
        // An older read that lands after a newer one started must not replace its result.
        if (!live || ticket !== connection()) return;
        replace(items, ticket);
        for (const apply of missed) apply();
        reading = null;
        missed = [];
      })
      .catch((err: unknown) => {
        if (!live || ticket !== connection()) return;
        reading = null;
        missed = [];
        // The next reconnect asks again, in case the daemon was upgraded.
        if (!isUnsupported(err)) retry = setTimeout(load, LIST_RETRY_MS);
      });
  }
  return {
    load,
    /** A live event: apply it now, and again over a read that may not include it. */
    event(apply: () => void): void {
      apply();
      if (reading !== null) missed.push(apply);
    },
    stop(): void {
      live = false;
      clearTimeout(retry);
    },
  };
}

export function useServerSyncRevamp(api: ApiInstance): void {
  useEffect(() => {
    let live = true;
    const loadedBases = new Set<string>();
    /** Changes whenever events may have been missed: a read started under an older value is stale. */
    const connection = () => _baseListTicket("spaces");

    const loadFolders = (kind: FolderBaseKind, id: string) =>
      quietly(async () => {
        const at = connection();
        const list = kind === "project" ? await api.listProjectFolders(id) : await api.listWorktreeFolders(id);
        if (live && at === connection()) useFoldersStore.getState().setFolders(kind, id, list);
      });

    const sessionBase = (s: Pick<Session, "worktreeId" | "projectId">) =>
      s.worktreeId
        ? (["worktree", s.worktreeId] as const)
        : s.projectId
          ? (["project", s.projectId] as const)
          : null;

    /** Folder lists of every base the server store knows that has not been fetched yet. */
    async function loadNewBases(): Promise<void> {
      const at = connection();
      const { projects, worktrees } = useServerStore.getState();
      const bases: [FolderBaseKind, string][] = [
        ...projects.map((p) => ["project", p.id] as [FolderBaseKind, string]),
        ...worktrees.map((w) => ["worktree", w.id] as [FolderBaseKind, string]),
      ].filter(([kind, id]) => !loadedBases.has(`${kind}:${id}`));
      for (const [kind, id] of bases) loadedBases.add(`${kind}:${id}`);
      for (let i = 0; i < bases.length && live && at === connection(); i += BATCH) {
        await Promise.all(bases.slice(i, i + BATCH).map(([kind, id]) => loadFolders(kind, id)));
      }
    }

    /** A space's layout saves also wait for a read that started after the connection loss. */
    const spaces = listSync(
      () => api.listSpaces(),
      (list, ticket) => {
        useSpacesStore.getState().setSpaces(list);
        _releaseBaseSaves("spaces", ticket);
      },
      connection,
    );
    const vibes = listSync(() => api.listVibes(), (list) => useVibesStore.getState().setVibes(list), connection);

    /** The connection the in-flight refresh belongs to. */
    let refreshing: number | null = null;
    /** Mount and the first `ws:open` land together; they share one round-trip. */
    function refresh(): void {
      spaces.load();
      vibes.load();
      const at = connection();
      if (refreshing === at) return;
      // A newer connection starts at once: queued behind the old run, a hung read would block it.
      refreshing = at;
      const current = () => live && at === connection();
      const machineRead = quietly(async () => {
        const machine = await api.getMachine();
        if (current()) useWorkspaceStore.getState().setMachine(machine);
      });
      loadedBases.clear();
      void Promise.all([machineRead, loadNewBases()]).finally(() => {
        if (refreshing === at) refreshing = null;
      });
    }

    const unsubscribeStore = useServerStore.subscribe((s, prev) => {
      if (s.projects !== prev.projects || s.worktrees !== prev.worktrees) void loadNewBases();
    });

    /** A session appearing or going changes its base's folder list (no event carries it). */
    const refreshFolderOf = (s: Session | undefined) => {
      const base = s?.dir ? sessionBase(s) : null;
      if (base) void loadFolders(base[0], base[1]);
    };
    const known = new Map<string, Session>();
    const remember = () => {
      for (const s of useServerStore.getState().sessions) if (s.dir) known.set(s.id, s);
    };

    const offConnection = _holdBaseSavesWhileOffline(api, "spaces");
    const offs = [
      api.on("ws:open", refresh),
      api.on("ws:resync", () => {
        _holdBaseSaves("spaces");
        refresh();
      }),
      api.on("space:upserted", (ev) => {
        if (ev.type === "space:upserted") spaces.event(() => useSpacesStore.getState().upsertSpace(ev.space));
      }),
      api.on("space:deleted", (ev) => {
        if (ev.type === "space:deleted") spaces.event(() => useSpacesStore.getState().removeSpace(ev.spaceId));
      }),
      api.on("space:members", (ev) => {
        if (ev.type !== "space:members") return;
        spaces.event(() => useSpacesStore.getState().setMembers(ev.spaceId, ev.rev, ev.members));
      }),
      api.on("vibe:upserted", (ev) => {
        if (ev.type === "vibe:upserted") vibes.event(() => useVibesStore.getState().upsertVibe(ev.vibe));
      }),
      api.on("vibe:deleted", (ev) => {
        if (ev.type !== "vibe:deleted") return;
        vibes.event(() => useVibesStore.getState().removeVibe(ev.vibeId));
        // Per-chat `session:deleted` events are not guaranteed.
        for (const s of useServerStore.getState().sessions.filter((x) => x.vibeId === ev.vibeId)) {
          useServerStore.getState().applySessionDeleted(s.id);
          useWorkspaceStore.getState().removeTilesForSession(s.id, undefined, s);
        }
      }),
      api.on("vibe:external", (ev) => {
        if (ev.type !== "vibe:external") return;
        useVibesStore.getState().setExternal(ev.vibeId, ev.file, {
          changedLines: ev.changedLines,
          ...(ev.previous !== undefined ? { previous: ev.previous } : {}),
        });
      }),
      api.on("folder:changed", (ev) => {
        if (ev.type === "folder:changed") useFoldersStore.getState().upsertFolder(ev.folder);
      }),
      api.on("machine:updated", (ev) => {
        if (ev.type === "machine:updated") useWorkspaceStore.getState().setMachine(ev.machine);
      }),
      api.on("session:viewed", (ev) => {
        if (ev.type === "session:viewed") {
          useServerStore.getState().applySessionUpdated(ev.sessionId, { lastViewedAt: ev.lastViewedAt });
        }
      }),
      api.on("session:created", (ev) => {
        if (ev.type === "session:created") refreshFolderOf(ev.snapshot);
      }),
      api.on("session:deleted", (ev) => {
        if (ev.type !== "session:deleted") return;
        refreshFolderOf(known.get(ev.sessionId));
        known.delete(ev.sessionId);
      }),
    ];
    remember();
    const unsubscribeKnown = useServerStore.subscribe((s, prev) => {
      if (s.sessions !== prev.sessions) remember();
    });
    refresh();
    return () => {
      live = false;
      spaces.stop();
      vibes.stop();
      offConnection();
      unsubscribeStore();
      unsubscribeKnown();
      for (const off of offs) off();
    };
  }, [api]);
}
