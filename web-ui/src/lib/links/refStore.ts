import { create } from "zustand";
import type { ApiInstance } from "@/api";
import type { FileScope, ResolveRefsResult } from "@/api/types";

/**
 * Client cache for `resolve-refs`: which candidate shas are real commits, and the repo's forge. Owns the
 * request side too: callers ask from an effect (never during render); requests are de-duplicated while in
 * flight, batched (50 ms debounce, <= 20 shas per call) and cached (hits for the page, misses and
 * failures for 30 s). An unknown entry means "plain text" - nothing here polls.
 */

export const REF_BATCH_MS = 50;
export const REF_BATCH_MAX = 20;
export const REF_MISS_TTL_MS = 30_000;

type Forge = NonNullable<ResolveRefsResult["forge"]>;

interface CommitEntry {
  /** Full sha, or null for a miss / failed probe. */
  full: string | null;
  at: number;
}
interface ForgeEntry {
  forge: Forge | null;
  at: number;
}

interface RefState {
  commits: Record<string, CommitEntry>;
  forges: Record<string, ForgeEntry>;
}

export const useRefStore = create<RefState>(() => ({ commits: {}, forges: {} }));

const ctxKey = (scope: FileScope, contextId: string) => `${scope}:${contextId}`;
const commitKey = (scope: FileScope, contextId: string, sha: string) => `${ctxKey(scope, contextId)}:${sha}`;

/** Hook: the confirmed full sha for `sha` in this context, or undefined while unknown / not a commit. */
export function useConfirmedCommit(scope: FileScope, contextId: string | null, sha: string): string | undefined {
  return useRefStore((s) => (contextId ? (s.commits[commitKey(scope, contextId, sha)]?.full ?? undefined) : undefined));
}

/** Hook: the repo's forge for this context, or undefined while unknown / none. */
export function useForge(scope: FileScope, contextId: string | null): Forge | undefined {
  return useRefStore((s) => (contextId ? (s.forges[ctxKey(scope, contextId)]?.forge ?? undefined) : undefined));
}

/** Non-hook read for the click handler. */
export function confirmedCommit(scope: FileScope, contextId: string, sha: string): string | undefined {
  return useRefStore.getState().commits[commitKey(scope, contextId, sha)]?.full ?? undefined;
}

interface Pending {
  api: ApiInstance;
  scope: FileScope;
  contextId: string;
  shas: Set<string>;
  forge: boolean;
}

const pending = new Map<string, Pending>();
const inFlight = new Set<string>(); // commit keys and forge keys currently being fetched
let timer: ReturnType<typeof setTimeout> | null = null;

const fresh = (at: number, hit: boolean) => hit || Date.now() - at < REF_MISS_TTL_MS;

/**
 * Ask for these shas (and, with `forge`, the repo's forge). A no-op for anything already cached, in
 * flight or batched. Call from an effect.
 */
export function requestRefs(
  api: ApiInstance,
  contextId: string,
  scope: FileScope,
  shas: string[],
  opts: { forge?: boolean } = {},
): void {
  const st = useRefStore.getState();
  const ck = ctxKey(scope, contextId);
  const wantShas = shas.filter((sha) => {
    const key = commitKey(scope, contextId, sha);
    if (inFlight.has(key)) return false;
    const e = st.commits[key];
    return !(e && fresh(e.at, e.full !== null));
  });
  const fk = `forge:${ck}`;
  const fe = st.forges[ck];
  const wantForge = !!opts.forge && !inFlight.has(fk) && !(fe && fresh(fe.at, fe.forge !== null));
  if (wantShas.length === 0 && !wantForge) return;

  let p = pending.get(ck);
  if (!p) {
    p = { api, scope, contextId, shas: new Set(), forge: false };
    pending.set(ck, p);
  }
  for (const sha of wantShas) {
    p.shas.add(sha);
    inFlight.add(commitKey(scope, contextId, sha));
  }
  if (wantForge) {
    p.forge = true;
    inFlight.add(fk);
  }
  if (!timer) timer = setTimeout(flush, REF_BATCH_MS);
}

async function flush(): Promise<void> {
  timer = null;
  const batches = [...pending.values()];
  pending.clear();
  await Promise.all(batches.map(runBatch));
}

async function runBatch(p: Pending): Promise<void> {
  const all = [...p.shas];
  const chunks: string[][] = [];
  for (let i = 0; i < all.length; i += REF_BATCH_MAX) chunks.push(all.slice(i, i + REF_BATCH_MAX));
  if (chunks.length === 0) chunks.push([]); // forge only
  const ck = ctxKey(p.scope, p.contextId);
  let forgeDone = !p.forge;
  for (const chunk of chunks) {
    const now = Date.now();
    let res: ResolveRefsResult | null = null;
    try {
      res = await p.api.resolveRefs(p.contextId, { shas: chunk }, p.scope);
    } catch {
      res = null; // failure: remembered as a 30 s miss, stays plain text
    }
    useRefStore.setState((s) => {
      const commits = { ...s.commits };
      for (const sha of chunk) {
        commits[commitKey(p.scope, p.contextId, sha)] = { full: res?.commits?.[sha] ?? null, at: now };
      }
      const forges = { ...s.forges };
      if (!forgeDone) forges[ck] = { forge: res?.forge ?? null, at: now };
      return { commits, forges };
    });
    forgeDone = true;
    for (const sha of chunk) inFlight.delete(commitKey(p.scope, p.contextId, sha));
  }
  inFlight.delete(`forge:${ck}`);
}

/** Test helper: forget everything. */
export function resetRefStore(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  pending.clear();
  inFlight.clear();
  useRefStore.setState({ commits: {}, forges: {} });
}
