import { useEffect } from "react";
import type { ApiInstance } from "@/api";
import type { WSEvent } from "@/api/types";
import { baseKey, type BaseRef } from "@/lib/baseLayout";
import {
  _bindBaseLayoutApi,
  _flushBaseLayouts,
  _onBaseLayoutEvent,
  _reconnectBaseLayouts,
  _watchBase,
} from "@/store/baseLayoutStore";

/**
 * The one fetch / event / reconnect path for the shared tab layouts. Mount once, in `Workspace`, with the base on
 * screen (null on pages that are not a base). Read the result with `useBaseView`.
 */
export function useBaseLayoutSync(api: ApiInstance, base: BaseRef | null): void {
  useEffect(() => {
    _bindBaseLayoutApi(api);
    const offs = [
      api.on("base:layout", (e) => _onBaseLayoutEvent(e as Extract<WSEvent, { type: "base:layout" }>)),
      api.on("ws:open", _reconnectBaseLayouts),
      api.on("ws:resync", _reconnectBaseLayouts),
    ];
    window.addEventListener("pagehide", _flushBaseLayouts);
    return () => {
      offs.forEach((off) => off());
      window.removeEventListener("pagehide", _flushBaseLayouts);
      _bindBaseLayoutApi(null);
    };
  }, [api]);

  // Declared after the bind: the first read needs the api.
  const key = base ? baseKey(base) : null;
  useEffect(() => {
    if (!base) return undefined;
    return _watchBase(base);
    // `key` stands for `base`, which callers rebuild on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key]);
}
