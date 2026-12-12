import { useEffect, useMemo, useReducer, useRef } from "react";
import type { ApiInstance } from "@/api";
import { readBuffer } from "./buffer";
import { engineFor, onDraftEngineReady, type DraftBinding } from "./engine";
import { legacyTextFor } from "./migrateLegacy";

/**
 * Bind one editor to a server-owned draft scope (Decision 9). `initialText` is a
 * synchronous first paint (buffer → server doc → legacy → ""); `onRemote` is
 * called whenever another client (or a sibling binding) changes the text. The
 * latest `onRemote` is read through a ref, so callers need not memoise it.
 *
 * With no engine (tests that never call `ensureDraftTextSync`) or a null scope,
 * every write is a no-op and the first paint is the sync local read.
 */
export function useDraftText(
  api: ApiInstance,
  scope: string | null,
  opts: { onRemote: (text: string) => void },
): DraftBinding {
  const onRemote = useRef(opts.onRemote);
  onRemote.current = opts.onRemote;
  const live = useRef<DraftBinding | null>(null);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const engine = scope === null ? undefined : engineFor(api);

  const initialText =
    scope === null ? "" : engine ? engine.initialText(scope) : (readBuffer(scope)?.text ?? legacyTextFor(scope));
  // The text the editor actually painted with this mount. `bind` reconciles it
  // against the record, so a doc that arrived before the (possibly delayed) bind
  // replaces the empty/legacy first paint instead of being overwritten by it.
  const renderedRef = useRef(initialText);

  useEffect(() => {
    if (scope === null || !engine) return;
    const binding = engine.bind(scope, (text) => onRemote.current(text), renderedRef.current);
    live.current = binding;
    return () => {
      live.current = null;
      binding.dispose();
    };
  }, [api, scope, engine]);

  useEffect(() => {
    if (engine || scope === null) return;
    // `ensureDraftTextSync` lives in a parent effect, and child effects run
    // first: the engine can appear after this render, possibly much later than
    // one tick. Bind when it is created (a one-shot timer that fired before it
    // existed left the editor unbound for good), or now if it already is.
    if (engineFor(api)) {
      rerender();
      return;
    }
    return onDraftEngineReady(api, rerender);
  }, [api, scope, engine]);

  // Built once: a keystroke changes `initialText`, and an identity change there
  // would re-run every caller's save/flush effects (an immediate PUT per
  // keystroke, F-03). The methods read `live.current` at call time.
  const fns = useMemo(
    () => ({
      save: (text: string) => live.current?.save(text),
      flush: (opts2?: { keepalive?: boolean }) => live.current?.flush(opts2),
      clear: () => live.current?.clear(),
      dispose: () => live.current?.dispose(),
    }),
    [],
  );

  return useMemo<DraftBinding>(() => ({ initialText, ...fns }), [initialText, fns]);
}
