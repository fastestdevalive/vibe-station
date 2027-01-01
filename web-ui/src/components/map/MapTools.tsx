import type { RefObject } from "react";
import { Maximize2, Minus, Plus, Workflow } from "lucide-react";
import { useMapViewStore } from "@/store/mapViewStore";

interface MapToolsProps {
  zoomPctRef?: RefObject<HTMLSpanElement | null>;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
}

function Legend() {
  return (
    <div className="map-legend">
      <span>
        <svg viewBox="0 0 26 10" aria-hidden="true">
          <path d="M1 5H18" />
          <path className="map-legend__head" d="M25 5L17 1.6L19 5L17 8.4Z" />
        </svg>
        Arrow points to the subagent
      </span>
      <span>
        <svg viewBox="0 0 22 10" aria-hidden="true">
          <path d="M1 5H21" />
        </svg>
        Same place
      </span>
      <span>
        <svg viewBox="0 0 22 10" aria-hidden="true">
          <path className="map-legend__dash" d="M1 5H21" />
        </svg>
        Another place
      </span>
    </div>
  );
}

export function MapTools({ zoomPctRef, onZoomIn, onZoomOut, onFit }: MapToolsProps) {
  const showLinks = useMapViewStore((s) => s.showLinks);
  const setShowLinks = useMapViewStore((s) => s.setShowLinks);
  return (
    <div className="map-tools">
      {showLinks ? <Legend /> : null}
      <div className="map-tools__set">
        <button
          type="button"
          className="map-tb map-tb--links"
          aria-pressed={showLinks}
          title={showLinks ? "Hide reporting lines" : "Show reporting lines"}
          onClick={() => setShowLinks(!showLinks)}
        >
          <Workflow size={13} aria-hidden />
          Reporting
        </button>
      </div>
      <div className="map-tools__set" role="group" aria-label="Zoom controls">
        <button type="button" className="map-tb" aria-label="Zoom out" title="Zoom out (-)" onClick={onZoomOut}>
          <Minus size={14} aria-hidden />
        </button>
        <span ref={zoomPctRef} className="map-tools__zp" aria-live="polite">
          100%
        </span>
        <button type="button" className="map-tb" aria-label="Zoom in" title="Zoom in (+)" onClick={onZoomIn}>
          <Plus size={14} aria-hidden />
        </button>
        <button type="button" className="map-tb" aria-label="Fit map" title="Fit the whole map (f)" onClick={onFit}>
          <Maximize2 size={13} aria-hidden />
        </button>
      </div>
    </div>
  );
}
