/** The map is fetched when first wanted: most windows never open it. */
import { useEffect, useState, type ComponentProps } from "react";
import type { MapLayer } from "./MapLayer";

let loaded: typeof MapLayer | null = null;
let loading: Promise<void> | null = null;

/** Called as the pointer or focus reaches the switch, so the first switch to the map still flies. */
export function preloadMap(): Promise<void> {
  loading ??= import("./MapLayer").then(
    (m) => {
      loaded = m.MapLayer;
    },
    () => {
      loading = null;
    },
  );
  return loading;
}

/** Not `React.lazy`: that draws nothing for one pass even when the code is already here, and the flight needs it. */
export function LazyMapLayer(props: ComponentProps<typeof MapLayer>) {
  const [Layer, setLayer] = useState(() => loaded);
  useEffect(() => {
    if (!Layer) void preloadMap().then(() => setLayer(() => loaded));
  }, [Layer]);
  return Layer ? <Layer {...props} /> : null;
}
