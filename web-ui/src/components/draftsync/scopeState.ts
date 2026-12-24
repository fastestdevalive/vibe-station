import type { ApiInstance } from "@/api";
import type { DraftTextDoc } from "@/api/types";
import { REPLACES_ANY, type DraftBuffer } from "./buffer";
import { decideRemote, type ScopeState } from "./reconcile";

/** `ScopeState` is declared by the pure reconcile helpers (Phase 1); re-exported
 *  here so the engine's state has one import site. Never redeclare it. */
export type { ScopeState };

/** The slice of `ApiInstance` the draft-sync engine drives (narrowed so tests can fake it). */
export type DraftTextApi = Pick<ApiInstance, "listDraftTexts" | "getDraftText" | "putDraftText" | "on">;

/** What `useDraftText` hands an editor (Decision 9). */
export interface DraftBinding {
  /** The first paint's text (buffer → server doc → legacy → ""). */
  initialText: string;
  save(text: string): void;
  flush(opts?: { keepalive?: boolean }): void;
  clear(): void;
  dispose(): void;
}

/** A scope's shared engine state (Decision 9: one per scope per api, shared by
 *  every binding of that scope on this page). */
export interface ScopeRecord extends ScopeState {
  scope: string;
  /** Same-page bindings of this scope; a local save updates the others (Decision 9). */
  listeners: Set<(text: string) => void>;
  /** Whether the server doc has been fetched yet (Decision 7's first-paint order). */
  docLoaded: boolean;
  /** Which local store the first paint came from, when the server doc was unknown. */
  seed: "buffer" | "legacy" | null;
  /** Debounce timer for the next PUT (Decision 5). */
  timer: ReturnType<typeof setTimeout> | null;
  /** Text waiting on that timer. */
  scheduled: string | null;
  /** Latest text waiting for the in-flight PUT to finish (one PUT per scope). */
  queued: string | null;
  queuedKeepalive: boolean;
  inflight: Promise<void> | null;
  /** Text the daemon rejected with 413; never retried unchanged (R7). */
  rejectedText: string | null;
  /** One-shot retry timer after a retryable PUT failure; at most one per scope. */
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** Consecutive retryable failures, for the capped backoff; reset on success. */
  retryAttempt: number;
  /** The scope is gone (a final 400/404, or `session:deleted`): never write it
   *  again, so a stale buffer cannot re-PUT on every reconnect (F-04). */
  gone: boolean;
}

/** `lastSynced` while the server's text must be replaced but is unknown: equal to no draft, so "" is still sent. */
export const UNKNOWN_TEXT = "\u0000unknown";

/** A scope's revision-0 empty doc (the server holds no row for it). */
export function emptyDoc(scope: string): DraftTextDoc {
  return { scope, text: "", revision: 0, updatedAt: null, clientId: null };
}

/**
 * Decision 7's first paint: buffer (when its base revision matches the loaded
 * doc, or no doc is loaded yet) → loaded doc → legacy key → "".
 */
export function resolveInitialText(
  doc: DraftTextDoc | null,
  buffer: DraftBuffer | null,
  legacy: string,
): { text: string; seed: "buffer" | "legacy" | null } {
  if (buffer?.baseRevision === REPLACES_ANY) return { text: buffer.text, seed: "buffer" };
  if (doc) {
    if (buffer && buffer.baseRevision === doc.revision) return { text: buffer.text, seed: "buffer" };
    return { text: doc.text, seed: null };
  }
  if (buffer) return { text: buffer.text, seed: "buffer" };
  if (legacy !== "") return { text: legacy, seed: "legacy" };
  return { text: "", seed: null };
}

/**
 * Build a scope's record. With no server doc yet, the seeded text is treated as
 * already synced (`lastSynced === localText`) so the doc that arrives with the
 * first fetch can win — a stale legacy draft must not overwrite the server.
 */
export function createRecord(
  scope: string,
  ownClientId: string,
  doc: DraftTextDoc | null,
  buffer: DraftBuffer | null,
  legacy: string,
): ScopeRecord {
  const { text, seed } = resolveInitialText(doc, buffer, legacy);
  const replaces = !doc && buffer?.baseRevision === REPLACES_ANY;
  return {
    scope,
    localText: text,
    lastSynced: doc ? doc.text : replaces ? UNKNOWN_TEXT : text,
    heldRevision: doc ? doc.revision : replaces ? REPLACES_ANY : 0,
    pendingRemote: null,
    ownClientId,
    listeners: new Set(),
    docLoaded: doc !== null,
    seed,
    timer: null,
    scheduled: null,
    queued: null,
    queuedKeepalive: false,
    inflight: null,
    rejectedText: null,
    retryTimer: null,
    retryAttempt: 0,
    gone: false,
  };
}

/** What one fetched doc means for a bound scope. */
export type DocArrival =
  /** Already held (stale revision, or our own write) — nothing to do. */
  | { kind: "none" }
  /** First doc for an unchanged editor: adopt it silently. */
  | { kind: "adopt"; revision: number; lastSynced: string }
  /** Server row is empty and the first paint came from the legacy key: keep it. */
  | { kind: "keepLocal"; revision: number }
  /** The stored buffer equals the doc: drop it. */
  | { kind: "clearBuffer"; revision: number; lastSynced: string }
  /** The stored buffer sits on exactly this revision: it is newer, PUT it. */
  | { kind: "flushBuffer"; text: string; serverText: string; revision: number }
  | { kind: "apply"; text: string; revision: number }
  | { kind: "pend"; text: string; revision: number }
  /** Typed onto a first paint the server had moved past: the typed part goes on top of the doc. */
  | { kind: "merge"; text: string; serverText: string; revision: number };

/**
 * Text typed before the first doc arrived, merged onto that doc. The editor showed `base` (its first paint, e.g. ""
 * on a cold reload) and the reader added `typed` after it; the doc is what the server really held. Returns null when
 * the local text no longer extends its base (it was rewritten, not appended to), where no clean merge exists.
 */
function mergeTypedOntoDoc(base: string, local: string, doc: string): string | null {
  if (!local.startsWith(base)) return null;
  const typed = local.slice(base.length);
  if (typed === "") return doc;
  if (doc === "") return typed;
  // Same rule as `append`: a new line unless one side already supplies the break.
  return /\s$/.test(doc) || /^\s/.test(typed) ? `${doc}${typed}` : `${doc}\n${typed}`;
}

/**
 * Decision 6 + Decision 4 for one fetched doc: a buffer based on exactly the
 * doc's revision is our unflushed edit and wins; a buffer on another revision is
 * stale and the server wins; a later refetch is just another remote event.
 */
export function planDocArrival(
  rec: Pick<ScopeState, "localText" | "lastSynced" | "heldRevision" | "ownClientId"> & {
    docLoaded: boolean;
    seed: ScopeRecord["seed"];
  },
  doc: DraftTextDoc,
  buffer: DraftBuffer | null,
): DocArrival {
  if (buffer && (buffer.baseRevision === doc.revision || buffer.baseRevision === REPLACES_ANY)) {
    return buffer.text === doc.text
      ? { kind: "clearBuffer", revision: doc.revision, lastSynced: doc.text }
      : { kind: "flushBuffer", text: buffer.text, serverText: doc.text, revision: doc.revision };
  }

  if (!rec.docLoaded) {
    // Typed before the first doc arrived (a cold reload shows an editable, still empty editor for ~25-55 ms). The
    // typed text is never lost; when the server held something else, the typed part goes on top of it instead of the
    // local text overwriting a draft the reader never saw. A rewrite with no clean merge keeps the
    // old rule: the dirty editor keeps its text and the doc pends (Decision 4).
    if (rec.localText !== rec.lastSynced) {
      if (doc.text !== rec.lastSynced) {
        const merged = mergeTypedOntoDoc(rec.lastSynced, rec.localText, doc.text);
        if (merged !== null) return { kind: "merge", text: merged, serverText: doc.text, revision: doc.revision };
      }
      return { kind: "pend", text: doc.text, revision: doc.revision };
    }
    // First doc for a record seeded from local storage (Decision 7).
    if (rec.seed === "legacy" && doc.text === "" && rec.localText !== "") {
      return { kind: "keepLocal", revision: doc.revision };
    }
    // The server wins over a stale local seed, and over an unchanged editor.
    if (doc.text !== rec.lastSynced || rec.seed !== null) {
      return { kind: "apply", text: doc.text, revision: doc.revision };
    }
    return { kind: "adopt", revision: doc.revision, lastSynced: doc.text };
  }

  const decision = decideRemote(rec, doc);
  if (decision === "ignore") return { kind: "none" };
  return decision === "apply"
    ? { kind: "apply", text: doc.text, revision: doc.revision }
    : { kind: "pend", text: doc.text, revision: doc.revision };
}

/** What folding one fetched doc needs from the engine besides the record itself. */
export interface DocFoldDeps {
  /** Drop a scope's stored buffer (stale, or consumed by a flush). */
  clearBuffer(scope: string): void;
  /** Queue a text immediately (a flushed buffer). */
  put(rec: ScopeRecord, text: string): void;
  /** Flush the editor's current text (Decision 6: a mounted dirty editor wins). */
  flush(rec: ScopeRecord): void;
  /** Set the text everywhere before notifying, so an applied remote never re-PUTs. */
  applyRemote(rec: ScopeRecord, text: string): void;
}

/** Set a remote text everywhere BEFORE notifying, so an apply never re-PUTs (Decision 4). */
export function applyRemoteText(
  rec: ScopeRecord,
  text: string,
  discardUnsent: (rec: ScopeRecord) => void,
): void {
  discardUnsent(rec); // nothing older than the applied remote may still be sent.
  rec.localText = text;
  rec.lastSynced = text;
  rec.pendingRemote = null;
  rec.seed = null;
  for (const listener of rec.listeners) listener(text);
}

/** Fold one `draft-text:changed` event into a bound scope (`decideRemote`, Decision 4). */
export function applyChangedEvent(
  rec: ScopeRecord,
  ev: { text: string; revision: number; clientId: string | null },
  discardUnsent: (rec: ScopeRecord) => void,
): void {
  const decision = decideRemote(rec, ev);
  if (decision === "ignore") return;
  rec.heldRevision = ev.revision;
  if (decision === "apply") applyRemoteText(rec, ev.text, discardUnsent);
  else rec.pendingRemote = { text: ev.text, revision: ev.revision };
}

/**
 * Fold one fetched doc into a bound scope (`planDocArrival`, Decision 6 + 4).
 * The state mutation lives here; the buffer, listener and outbox effects are
 * injected, so the engine keeps no fold logic of its own.
 */
export function foldDocArrival(
  rec: ScopeRecord,
  doc: DraftTextDoc,
  buffer: DraftBuffer | null,
  deps: DocFoldDeps,
): void {
  const plan = planDocArrival(rec, doc, buffer);
  if (plan.kind === "none") {
    // A failed write with no server change and no buffer (storage unavailable):
    // the mounted editor still owns its text.
    if (rec.listeners.size > 0 && rec.localText !== rec.lastSynced) deps.flush(rec);
    return;
  }
  // A buffer on another revision is stale: the server moved on (Decision 6).
  if (buffer && plan.kind !== "flushBuffer") deps.clearBuffer(doc.scope);
  rec.docLoaded = true;
  rec.heldRevision = Math.max(rec.heldRevision, plan.revision);

  switch (plan.kind) {
    case "merge":
      rec.localText = plan.text;
      rec.lastSynced = plan.serverText;
      rec.heldRevision = plan.revision;
      rec.pendingRemote = null;
      rec.seed = null;
      for (const listener of rec.listeners) listener(plan.text);
      // `flush` drops the typed text's debounced PUT (it would overwrite the merge), buffers the merge and sends it.
      deps.flush(rec);
      return;
    case "flushBuffer":
      rec.localText = plan.text;
      rec.lastSynced = plan.serverText;
      rec.heldRevision = plan.revision;
      rec.seed = null;
      for (const listener of rec.listeners) listener(plan.text);
      deps.put(rec, plan.text);
      return;
    case "apply":
      deps.applyRemote(rec, plan.text);
      return;
    case "pend":
      rec.pendingRemote = { text: plan.text, revision: plan.revision };
      // D6: a mounted dirty editor wins by flush order; an unbound one yields
      // to the server.
      if (rec.listeners.size > 0) deps.flush(rec);
      else {
        deps.applyRemote(rec, plan.text);
        deps.clearBuffer(doc.scope);
      }
      return;
    default:
      rec.lastSynced = plan.kind === "keepLocal" ? "" : plan.lastSynced;
  }
}

