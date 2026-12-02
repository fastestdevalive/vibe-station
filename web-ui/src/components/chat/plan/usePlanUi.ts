import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { NormalizedEvent, SessionPlan } from "../../../api/types";
import { useServerStore } from "@/hooks/useServerStore";
import {
  DISMISSED_PREFIX,
  OPEN_PREFIX,
  countPlanTurns,
  dismissKey,
  dismissStorageKey,
  markFor,
  normaliseEntries,
  openStorageKey,
  phaseOf,
  planDecay,
  planExpiry,
  holdDecay,
  type PlanDecay,
  summarise,
  type PlanMark,
  type PlanView,
} from "./planModel";

export interface UsePlanViewArgs {
  sessionId: string;
  channel: string | undefined;
  live: boolean;
  plan?: SessionPlan;
  /** The loaded transcript window: user turns after the plan row decay it (`planDecay`). */
  events?: readonly Pick<NormalizedEvent, "id" | "kind" | "turnId" | "silent">[];
  /** The turn running now (`meta.activeTurnId`). */
  activeTurnId?: string;
}

/** setTimeout's ceiling (about 24.8 days); the 24 hour limits are far inside it. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/**
 * The clock for the 24 hour limits: ONE timeout to the exact expiry (`planExpiry`), re-armed only
 * when the expiry moves. No expiry (nothing time-limited is on screen) means no timer at all.
 */
function useNow(expiry: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiry === null) return;
    const wait = expiry - Date.now();
    if (wait <= 0) {
      setNow(Date.now());
      return;
    }
    const t = setTimeout(() => setNow(Date.now()), Math.min(wait + 1, MAX_TIMEOUT_MS));
    return () => clearTimeout(t);
  }, [expiry, now]);
  return now;
}

/** Reads this device's mark; a plain string is the older format (just the dismissed plan's key). */
function parseMark(raw: string | null): PlanMark | null {
  if (!raw) return null;
  if (!raw.startsWith("{")) return { key: raw, base: 0, mode: "chip", at: Number.POSITIVE_INFINITY };
  try {
    const m = JSON.parse(raw) as Partial<PlanMark>;
    if (typeof m.key !== "string" || typeof m.base !== "number" || (m.mode !== "chip" && m.mode !== "row")) return null;
    return { key: m.key, base: m.base, mode: m.mode, at: typeof m.at === "number" ? m.at : 0 };
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();
function notify(): void {
  listeners.forEach((l) => l());
}
function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (private window / blocked): the choice just doesn't persist.
  }
  notify();
}

/** Persisted open state of the plan list (per device). */
export function readPlanOpen(sessionId: string): boolean {
  return read(openStorageKey(sessionId)) === "1";
}
export function writePlanOpen(sessionId: string, open: boolean): void {
  write(openStorageKey(sessionId), open ? "1" : null);
}

/** Drops stored plan UI keys of sessions that no longer exist. */
export function prunePlanUi(sessionIds: Iterable<string>): void {
  const keep = new Set(sessionIds);
  try {
    const stale: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      const prefix = k.startsWith(DISMISSED_PREFIX) ? DISMISSED_PREFIX : k.startsWith(OPEN_PREFIX) ? OPEN_PREFIX : null;
      if (prefix && !keep.has(k.slice(prefix.length))) stale.push(k);
    }
    stale.forEach((k) => localStorage.removeItem(k));
  } catch {
    // ignore
  }
}

let pruned = false;
/** Prunes once per page load, after the server store has loaded its sessions. */
function usePruneOnce(): void {
  const loaded = useServerStore((s) => s.loaded);
  const sessions = useServerStore((s) => s.sessions);
  useEffect(() => {
    if (!loaded || pruned) return;
    pruned = true;
    prunePlanUi(sessions.map((s) => s.id));
  }, [loaded, sessions]);
}

/** Test hook: lets a test run the once-per-load prune again. */
export function resetPlanPruneForTest(): void {
  pruned = false;
}

/** Null when there is nothing to show (not json, no plan, or it has decayed away). */
export function usePlanView({ sessionId, channel, live, plan, events, activeTurnId }: UsePlanViewArgs): PlanView | null {
  usePruneOnce();
  const storageKey = dismissStorageKey(sessionId);
  const stored = useSyncExternalStore(
    subscribe,
    () => read(storageKey),
    () => null,
  );
  const planEventId = plan?.eventId;
  const serverTurns = plan?.turnsSincePlan;
  const turns = useMemo(
    () => countPlanTurns(events ?? [], planEventId, live ? activeTurnId : undefined, serverTurns),
    [events, planEventId, live, activeTurnId, serverTurns],
  );
  const planAt = plan ? Date.parse(plan.ts) : Number.NaN;
  const mark = useMemo(() => parseMark(stored), [stored]);
  const save = useCallback(
    (key: string, mode: PlanMark["mode"]) => write(storageKey, JSON.stringify(markFor(key, mode, turns, Date.now()))),
    [storageKey, turns],
  );

  const [held, setHeld] = useState(false);
  const hold = useCallback((on: boolean) => setHeld(on), []);
  const shown = useRef<PlanDecay | null>(null);
  const base = useMemo(() => {
    if (channel !== "json" || !plan) return null;
    const earlier = turns.running || (live && !!activeTurnId && !!plan.turnId && plan.turnId !== activeTurnId);
    const phase = phaseOf(plan, live, earlier);
    if (phase === "empty") return null;
    const entries = normaliseEntries(plan.entries);
    const key = dismissKey(entries);
    const own = mark && mark.key === key ? mark : null;
    return { phase, entries, key, own };
  }, [channel, plan, live, activeTurnId, turns, mark]);
  const expiry = base ? planExpiry({ phase: base.phase, turns, mark: base.own, planAt }) : null;
  const now = useNow(expiry);

  return useMemo(() => {
    if (!base || !plan) {
      shown.current = null;
      return null;
    }
    const { phase, entries, key, own } = base;
    const decay = holdDecay(planDecay({ phase, turns, mark: own, planAt, now }), shown.current, held);
    shown.current = decay;
    if (decay === "gone") return null;
    return {
      plan,
      entries,
      summary: summarise(entries),
      phase,
      dismissed: decay === "chip",
      dismiss: () => save(key, "chip"),
      restore: () => save(key, "row"),
      hold,
    };
  }, [base, plan, turns, planAt, now, held, save, hold]);
}
