import type { ApiInstance } from "@/api";
import type { DraftTextDoc, WSEvent } from "@/api/types";
import { bufferedScopes, clearBuffer, readBuffer, REPLACES_ANY, writeBuffer } from "./buffer";
import { getClientId } from "./clientId";
import { subagentDraftScope, vibeDraftScope } from "./constants";
import { startGlobalDraftMirror } from "./globalDraftMirror";
import {
  legacyTextFor,
  migrateLegacy,
  migrateLocalDrafts,
  removeLocalDraft,
  type LegacyImportTarget,
} from "./migrateLegacy";
import { ScopeOutbox } from "./outbox";
import {
  applyChangedEvent,
  applyRemoteText,
  createRecord,
  emptyDoc,
  foldDocArrival,
  resolveInitialText,
  UNKNOWN_TEXT,
  type DocFoldDeps,
  type DraftBinding,
  type DraftTextApi,
  type ScopeRecord,
} from "./scopeState";

/** The binding shape lives with the scope state it describes; re-exported here
 *  so `useDraftText`/`index.ts` keep one import site. */
export type { DraftBinding };

type ChangedEvent = Extract<WSEvent, { type: "draft-text:changed" }>;

const engines = new WeakMap<object, DraftTextEngine>();

/** The one engine per api instance, if `ensureDraftTextSync` has run (Decision 9). */
export function engineFor(api: ApiInstance): DraftTextEngine | undefined {
  return engines.get(api as unknown as object);
}

const readyListeners = new WeakMap<object, Set<() => void>>();

/** Calls `cb` once when `api`'s engine is created (an editor that mounted first binds then, however late that is).
 *  Returns the unsubscribe. */
export function onDraftEngineReady(api: ApiInstance, cb: () => void): () => void {
  const key = api as unknown as object;
  let set = readyListeners.get(key);
  if (!set) readyListeners.set(key, (set = new Set()));
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

/** Create (once) the page's draft-sync engine: subscribe the WS event, fetch
 *  once now, and refetch on `ws:open` / `ws:resync` (Decision 9). */
export function ensureDraftTextSync(api: ApiInstance): void {
  const key = api as unknown as object;
  if (engines.has(key)) return;
  const engine = new DraftTextEngine(api as DraftTextApi);
  engines.set(key, engine);
  engine.start();
  const waiting = readyListeners.get(key);
  readyListeners.delete(key);
  for (const cb of waiting ?? []) cb();
}

/** Append to a scope's draft with no editor mounted (Decision 9). Inert without
 *  an engine — a test that never ensures one keeps the legacy localStorage path. */
export function appendDraftText(api: ApiInstance, scope: string, text: string): void {
  engineFor(api)?.append(scope, text);
}

/** Set a scope's draft with no editor mounted (e.g. a Tier-1 → Tier-2 demote,
 *  which must carry the preserved prompt into `global-new`). Inert without an
 *  engine, like `appendDraftText`: the engine stays the only writer (F-02). */
export function setDraftText(api: ApiInstance, scope: string, text: string): void {
  engineFor(api)?.save(scope, text);
}

/** A scope's text with no editor bound (a tab's title, the "discard?" check). */
export function readDraftText(api: ApiInstance, scope: string): string {
  return engineFor(api)?.initialText(scope) ?? readBuffer(scope)?.text ?? legacyTextFor(scope);
}

/** Every scope starting with `prefix` that holds text, by scope. Empty until the engine runs. */
export function draftTextsUnder(api: ApiInstance, prefix: string): [scope: string, text: string][] {
  return engineFor(api)?.textsUnder(prefix) ?? [];
}

/** Whether a discard could lose text: there is some, or the server's text for the scope is not known yet. */
export function mayHaveDraftText(api: ApiInstance, scope: string): boolean {
  return readDraftText(api, scope).trim() !== "" || engineFor(api)?.isUnknown(scope) === true;
}

/** Empty a scope's draft on every client (Start, Discard), with or without an editor bound. */
export function clearDraftText(api: ApiInstance, scope: string): void {
  const engine = engineFor(api);
  if (engine) return engine.discard(scope);
  removeLocalDraft(scope);
  clearBuffer(scope);
}

/**
 * The client draft-sync owner: one per api instance. Holds every scope's shared
 * state, the server-doc cache and the one-time legacy import. The per-scope write
 * queue lives in `outbox.ts` (`ScopeOutbox`), the Decision 4 folding in
 * `reconcile.ts`.
 */
export class DraftTextEngine implements LegacyImportTarget {
  /** Raw Tier-2 prompt read synchronously at creation, before anything can
   *  rewrite the persisted store (Decision 7). */
  readonly globalPromptSnapshot: string | null;

  private readonly records = new Map<string, ScopeRecord>();
  private readonly docs = new Map<string, DraftTextDoc>();
  private readonly ownClientId: string;
  private readonly outbox: ScopeOutbox;
  /** The buffer/listener/outbox effects `foldDocArrival` drives. */
  private readonly foldDeps: DocFoldDeps = {
    clearBuffer,
    put: (rec, text) => this.outbox.put(rec, text),
    flush: (rec) => this.outbox.flush(rec),
    applyRemote: (rec, text) => this.applyRemote(rec, text),
  };
  private readonly offs: Array<() => void> = [];
  private fetching: Promise<void> | null = null;
  /** Whether the first successful bulk fetch has returned: from then on a scope
   *  missing from the list is a KNOWN revision-0 empty doc, not an unknown one. */
  private listed = false;
  private migrated = false;
  /** The `global-new` mirror's teardown (Decision 10). */
  private mirrorStop: (() => void) | null = null;
  /** Told when any scope's text may have changed. */
  private readonly watchers = new Set<() => void>();

  constructor(
    private readonly api: DraftTextApi,
    clientId: string = getClientId(),
  ) {
    this.ownClientId = clientId;
    this.globalPromptSnapshot = legacyTextFor("global-new") || null;
    this.outbox = new ScopeOutbox({
      api,
      ownClientId: clientId,
      applyRemote: (rec, text) => this.applyRemote(rec, text),
      onDoc: (doc) => this.docs.set(doc.scope, doc),
    });
  }

  /** Wire the WS subscriptions, the pagehide flush and the initial fetch. */
  start(): void {
    this.offs.push(
      this.api.on("draft-text:changed", (ev) => {
        if (ev.type === "draft-text:changed") this.onChanged(ev);
      }),
    );
    const refetch = () => void this.fetch();
    this.offs.push(this.api.on("ws:open", refetch));
    this.offs.push(this.api.on("ws:resync", refetch));
    // A deleted session's draft scope can never be written again: drop its
    // buffer so a reconnect does not re-PUT it (F-04, CUJ5).
    this.offs.push(
      this.api.on("session:deleted", (ev) => {
        if (ev.type !== "session:deleted") return;
        this.dropScope(ev.sessionId);
        this.dropScope(subagentDraftScope(ev.sessionId));
      }),
    );
    this.offs.push(
      this.api.on("vibe:deleted", (ev) => {
        if (ev.type !== "vibe:deleted") return;
        const own = vibeDraftScope(ev.vibeId);
        for (const scope of new Set([...this.records.keys(), ...bufferedScopes()])) {
          if (scope === own || scope.startsWith(`${own}:`)) this.dropScope(scope);
        }
      }),
    );
    if (typeof window !== "undefined") {
      const onPageHide = () => this.outbox.pageHide(this.records.values());
      const onOnline = () => this.outbox.retryNow(this.records.values());
      window.addEventListener("pagehide", onPageHide);
      window.addEventListener("online", onOnline);
      this.offs.push(() => window.removeEventListener("pagehide", onPageHide));
      this.offs.push(() => window.removeEventListener("online", onOnline));
    }
    // Decision 10: the sidebar's Tier-2 draft mirrors this scope both ways.
    this.mirrorStop = startGlobalDraftMirror(this);
    void this.fetch();
  }

  stop(): void {
    this.mirrorStop?.();
    this.mirrorStop = null;
    for (const off of this.offs.splice(0)) off();
    this.outbox.stop(this.records.values());
  }

  /** Watch every scope's text. */
  watch(cb: () => void): () => void {
    this.watchers.add(cb);
    return () => {
      this.watchers.delete(cb);
    };
  }

  private changed(): void {
    for (const cb of this.watchers) cb();
  }

  // ── Bindings ────────────────────────────────────────────────────────────────

  /** The first paint (Decision 7), read without creating the record: safe to call
   *  during render (the effect's `bind` resolves the same value). */
  initialText(scope: string): string {
    const rec = this.records.get(scope);
    if (rec) return rec.localText;
    return resolveInitialText(this.knownDoc(scope), readBuffer(scope), legacyTextFor(scope)).text;
  }

  textsUnder(prefix: string): [scope: string, text: string][] {
    return [...new Set([...this.docs.keys(), ...this.records.keys()])]
      .filter((scope) => scope.startsWith(prefix))
      .sort()
      .map((scope): [string, string] => [scope, this.initialText(scope)])
      .filter(([, text]) => text.trim() !== "");
  }

  bind(scope: string, onRemote: (text: string) => void, rendered?: string): DraftBinding {
    const rec = this.ensureRecord(scope);
    rec.listeners.add(onRemote);
    // The record wins over the caller's first paint (F-01): nothing can have
    // been typed between that render and this effect, so a mismatch means the
    // text arrived from the server (or a buffer) in the meantime.
    if (rendered !== undefined && rendered !== rec.localText) onRemote(rec.localText);
    return {
      initialText: rec.localText,
      save: (text) => this.save(scope, text, onRemote),
      flush: (opts) => this.outbox.flush(rec, opts),
      clear: () => this.clear(scope),
      dispose: () => {
        rec.listeners.delete(onRemote);
        this.outbox.flush(rec);
      },
    };
  }

  /** Debounced save; a local edit also updates same-page sibling bindings. */
  save(scope: string, text: string, caller?: (text: string) => void): void {
    const rec = this.ensureRecord(scope);
    if (rec.gone) return; // a deleted/final-4xx scope is never written again (F-04).
    if (text === rec.rejectedText) return; // 413: this exact text is never retried.
    if (text === rec.localText) return; // nothing changed: notify/send nothing (F-01).
    rec.localText = text;
    rec.seed = null;
    for (const listener of rec.listeners) if (listener !== caller) listener(text);
    this.outbox.save(rec, text);
    this.changed();
  }

  /**
   * Clear everywhere and PUT "" (Decision 5). `replaceUnseen` is for a Start or Discard, which throws the whole draft
   * away; a send must not, or it would empty text another device holds that this page has not shown yet.
   */
  clear(scope: string, replaceUnseen = false): void {
    const rec = this.records.get(scope);
    if (!rec) return;
    this.outbox.cancel(rec);
    rec.localText = "";
    rec.seed = null;
    rec.pendingRemote = null;
    rec.rejectedText = null;
    for (const listener of rec.listeners) listener("");
    // A send after an unacked discard keeps that discard's marker.
    const replaces = rec.heldRevision === REPLACES_ANY || (replaceUnseen && !rec.docLoaded);
    if (!replaces) clearBuffer(scope);
    else {
      // The server may hold text this page has not seen: keep the clear (across a reload too) until it is acked.
      rec.heldRevision = REPLACES_ANY;
      rec.lastSynced = UNKNOWN_TEXT;
      writeBuffer(scope, "", REPLACES_ANY);
    }
    this.outbox.put(rec, "");
    this.changed();
  }

  /** Neither the list nor an event has said what the server holds for this scope. */
  isUnknown(scope: string): boolean {
    return this.knownDoc(scope) === null && !this.records.get(scope)?.docLoaded;
  }

  /** `clear`, for a scope that may have no editor (and so no record) yet. */
  discard(scope: string): void {
    removeLocalDraft(scope);
    this.ensureRecord(scope);
    this.clear(scope, true);
  }

  /** One-time legacy import (Decision 7): show the text on bound editors and PUT it. */
  importLocal(scope: string, text: string): void {
    if (text === "") return;
    const rec = this.ensureRecord(scope);
    if (rec.localText !== "" && rec.localText !== text) return; // typed/buffered text already wins
    // `migrateLegacy` only imports into an empty row, so this IS what the server
    // holds: recording it makes the import a real dirty write (and one PUT).
    rec.lastSynced = this.serverText(scope);
    rec.docLoaded = true;
    rec.localText = text;
    rec.seed = null;
    for (const listener of rec.listeners) listener(text);
    writeBuffer(scope, text, rec.heldRevision);
    this.outbox.put(rec, text);
    this.changed();
  }

  /** Append to a scope's draft with no editor mounted (new line unless empty). */
  append(scope: string, text: string): void {
    if (text.trim() === "") return;
    const rec = this.ensureRecord(scope);
    this.save(scope, rec.localText.trim().length > 0 ? `${rec.localText}\n${text}` : text);
  }

  // ── Server → client ─────────────────────────────────────────────────────────

  /** The server's text for a scope ("" for an absent row), for `migrateLegacy`. */
  serverText(scope: string): string {
    return this.docs.get(scope)?.text ?? "";
  }

  private onChanged(ev: ChangedEvent): void {
    const doc: DraftTextDoc = {
      scope: ev.scope,
      text: ev.text,
      revision: ev.revision,
      updatedAt: ev.updatedAt,
      clientId: ev.clientId,
    };
    this.docs.set(ev.scope, doc);
    const rec = this.records.get(ev.scope);
    if (rec) applyChangedEvent(rec, ev, (r) => this.outbox.discardUnsent(r));
    this.changed();
  }

  /** Set the text everywhere BEFORE notifying, so an apply never re-PUTs (Decision 4). */
  private applyRemote(rec: ScopeRecord, text: string): void {
    applyRemoteText(rec, text, (r) => this.outbox.discardUnsent(r));
    this.changed();
  }

  /** Its session or Vibe was deleted: the draft scope is gone for good (F-04, CUJ5). */
  private dropScope(scope: string): void {
    clearBuffer(scope);
    const rec = this.records.get(scope);
    if (!rec) return;
    rec.gone = true;
    rec.lastSynced = rec.localText; // a flush/pagehide then has nothing to send.
    this.outbox.discardUnsent(rec);
    if (rec.listeners.size === 0) this.records.delete(scope);
  }

  private fetch(): Promise<void> {
    if (this.fetching) return this.fetching;
    const run = (async () => {
      try {
        const drafts = await this.api.listDraftTexts();
        this.listed = true;
        const seen = new Set<string>();
        for (const doc of drafts) {
          seen.add(doc.scope);
          this.absorbDoc(doc);
        }
        // A bound scope absent from the list is revision 0 — its buffer may still
        // match that base and must be flushed (Decision 6).
        for (const rec of this.records.values()) {
          if (!seen.has(rec.scope)) this.absorbDoc(emptyDoc(rec.scope));
        }
        // A buffer can outlive its editor: flush or drop it with no binding mounted.
        for (const scope of bufferedScopes()) {
          if (this.records.has(scope)) continue;
          this.ensureRecord(scope);
          this.absorbDoc(this.docs.get(scope) ?? emptyDoc(scope));
        }
        if (!this.migrated) {
          this.migrated = true;
          migrateLegacy(this);
          migrateLocalDrafts(this);
        }
        this.changed();
      } catch {
        // Offline: buffers stay; the next ws:open / ws:resync retries.
      } finally {
        this.fetching = null;
      }
    })();
    this.fetching = run;
    return run;
  }

  /** The server doc for a scope: once the list has returned, a missing scope is
   *  a known revision-0 empty doc rather than an unknown one. */
  private knownDoc(scope: string): DraftTextDoc | null {
    return this.docs.get(scope) ?? (this.listed ? emptyDoc(scope) : null);
  }

  /** Fold one fetched doc into a bound scope (`foldDocArrival`, Decision 6 + 4). */
  private absorbDoc(doc: DraftTextDoc): void {
    this.docs.set(doc.scope, doc);
    const rec = this.records.get(doc.scope);
    if (rec) foldDocArrival(rec, doc, readBuffer(doc.scope), this.foldDeps);
  }

  private ensureRecord(scope: string): ScopeRecord {
    const existing = this.records.get(scope);
    if (existing) return existing;
    const doc = this.knownDoc(scope);
    const buffer = readBuffer(scope);
    const rec = createRecord(scope, this.ownClientId, doc, buffer, legacyTextFor(scope));
    this.records.set(scope, rec);
    if (doc && buffer) {
      const stale = buffer.baseRevision !== doc.revision && buffer.baseRevision !== REPLACES_ANY;
      if (stale || buffer.text === doc.text) clearBuffer(scope);
      else this.outbox.put(rec, buffer.text);
    }
    return rec;
  }
}
