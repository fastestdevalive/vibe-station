import type { FocusLitState } from "../camera/focus";
import { casing, lineD, type ArrowLink } from "../routing/arrows";
import { reportsText } from "../routing/leadWords";
import { headTransform } from "../routing/rim";

/**
 * The reporting lines, one per agent that has a lead, with its only head at that agent. Solid: both work in
 * the same place. Dashed: the lead is in another one. Highlighting is done on the DOM (MapSigns).
 */
export function MapArrows({ links, focusLit }: { links: ArrowLink[]; focusLit?: FocusLitState }) {
  return (
    <svg className="map-svg-over" role="group" aria-label="Reporting lines">
      {links.map((l) => {
        const d = lineD(l.pts);
        const dimmed = !!focusLit?.focused && !focusLit.litAgentIds.has(l.childId);
        return (
          <g
            key={l.childId}
            className={`map-link ${l.lead.same ? "is-same" : "is-far"}${dimmed ? " is-dimmed" : ""}`}
            data-link={l.childId}
            tabIndex={0}
            role="img"
            aria-label={reportsText(l.childName, l.lead)}
          >
            <path className="map-link__casing" d={casing(l)} />
            <path className="map-link__hit" d={d} />
            <path className="map-link__line" d={d} />
            <g className="map-link__head" transform={headTransform(l.pts)}>
              <path d="M.5 0L-8 -3.8L-6 0L-8 3.8Z" />
            </g>
          </g>
        );
      })}
    </svg>
  );
}
