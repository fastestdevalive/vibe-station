import type { ApiInstance } from "@/api";
import type { BaseRef } from "@/lib/baseLayout";
import { MapView } from "./MapView";
import "@/styles/map.css";
import "@/styles/mapTree.css";

interface MapLayerProps {
  api: ApiInstance;
  base: BaseRef;
  isMobile: boolean;
  /** Tabs are back; the map stays, unseen and inert, until the agents have landed. */
  leaving?: boolean;
}

export function MapLayer({ api, base, isMobile, leaving = false }: MapLayerProps) {
  return (
    <div
      className={`map-layer${leaving ? " map-layer--leaving" : ""}`}
      data-testid="map-layer"
      inert={leaving}
      aria-hidden={leaving || undefined}
    >
      <MapView api={api} base={base} isMobile={isMobile} leaving={leaving} />
    </div>
  );
}
