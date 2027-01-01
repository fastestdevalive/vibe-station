import { useMemo } from "react";
import type { FocusLitState } from "../camera/focus";
import type { MapAgent, MapGroup, MapLayout, MapPlace } from "../model/types";
import { vibeColorCss } from "../model/vibeColor";
import { MAIN_WIDTH } from "../layout/geometry";
import type { Merge } from "../motion/mergeEffect";

interface MapTracksProps {
  layout: MapLayout;
  placesById: Map<string, MapPlace>;
  agents: MapAgent[];
  focusLit?: FocusLitState;
  vibeColor?: string;
  /** Merge commits to mark on main, oldest first. */
  merges?: Merge[];
  /** Merges still being played, and those of them whose commit has landed. */
  merging?: ReadonlySet<string>;
  landed?: ReadonlySet<string>;
}

function trackColor(place: MapPlace | undefined): string {
  if (place?.pr?.state === "open") return "var(--pr-open)";
  if (place?.pr?.state === "merged") return "var(--pr-merged)";
  return "var(--map-track, var(--fg-muted))";
}

export function MapTracks({ layout, placesById, agents, focusLit, vibeColor, merges, merging, landed }: MapTracksProps) {
  const workingPlaces = useMemo(() => {
    const set = new Set<string>();
    for (const a of agents) {
      if (a.liveState === "working") set.add(a.placeId);
    }
    return set;
  }, [agents]);
  return (
    <svg className="map-svg-under" aria-hidden="true">
      <defs>
        <linearGradient id="map-veil-h">
          <stop offset="0" className="map-v0" />
          <stop offset="0.3" className="map-v1" />
          <stop offset="0.7" className="map-v1" />
          <stop offset="1" className="map-v0" />
        </linearGradient>
        <linearGradient id="map-veil-v" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="map-v0" />
          <stop offset="0.3" className="map-v1" />
          <stop offset="0.7" className="map-v1" />
          <stop offset="1" className="map-v0" />
        </linearGradient>
        <linearGradient id="map-fade-h">
          <stop offset="0" className="map-f0" />
          <stop offset="0.8" className="map-f1" />
        </linearGradient>
        <linearGradient id="map-fade-v" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0.2" className="map-f1" />
          <stop offset="1" className="map-f0" />
        </linearGradient>
      </defs>

      {layout.mains.map((m) => {
        const place = placesById.get(m.placeId);
        const mainStroke = place?.kind === "vibe" ? vibeColor : undefined;
        return (
          <g key={`main:${m.placeId}`}>
            {/* `data-*` and `pathLength`: the transition draws the line from a point on it (motion/scene.ts). */}
            {/* A ground under the line, drawn only on a wallpaper (mapTree.css). */}
            <path className="map-halo map-halo--main" d={m.d} />
            <path
              className="map-main"
              d={m.d}
              pathLength={1}
              data-main={m.placeId}
              data-from={m.a}
              data-to={m.b}
              style={mainStroke ? { stroke: mainStroke } : undefined}
            />
          {!m.noGit && m.olderLen > 0 ? (
            layout.vertical ? (
              <rect
                className="map-older"
                x={m.x - MAIN_WIDTH / 2}
                y={m.olderAt}
                width={MAIN_WIDTH}
                height={m.olderLen}
                fill="url(#map-fade-v)"
              />
            ) : (
              <rect
                className="map-older"
                x={m.olderAt}
                y={m.y - MAIN_WIDTH / 2}
                width={m.olderLen}
                height={MAIN_WIDTH}
                fill="url(#map-fade-h)"
              />
            )
          ) : null}
          {m.mergeDot ? <circle className="map-fork" cx={m.mergeDot.x} cy={m.mergeDot.y} r={3.5} /> : null}
        </g>
        );
      })}

      {layout.mains.flatMap((m) => {
        const tip = layout.tips[m.placeId] ?? m.mergeDot;
        if (!tip) return [];
        // The newest sits at the head of main, older ones step back once it has landed there.
        const all = (merges ?? []).filter((g) => g.projectId === m.projectId);
        const onMain = all.filter((g) => !merging?.has(g.id) || landed?.has(g.id)).reverse();
        const coming = all.filter((g) => !onMain.includes(g));
        return [...onMain.map((g, i) => [g, i] as const), ...coming.map((g) => [g, 0] as const)].slice(0, 5).map(([g, i]) => {
          const x = tip.x - (layout.vertical ? 0 : i * 34);
          const y = tip.y - (layout.vertical ? i * 22 : 0);
          return (
            <g key={`mg:${g.id}`} className="map-merge" data-mg={g.id} data-key={`mg:${g.id}`} data-x={x} data-y={y} transform={`translate(${x} ${y})`}>
              <circle r={7.5} />
              {g.number ? (
                <text className={layout.vertical ? "is-left" : undefined} x={layout.vertical ? 13 : 0} y={layout.vertical ? 4 : 22}>
                  #{g.number}
                </text>
              ) : null}
            </g>
          );
        });
      })}

      {layout.gaps.map((g) => (
        <g
          key={g.key}
          className="map-gap"
          data-key={`g:${g.key}`}
          data-gap={`${g.count} commit${g.count === 1 ? "" : "s"}`}
          transform={`translate(${g.x} ${g.y})`}
        >
          {layout.vertical ? (
            <>
              <rect
                className="map-veil"
                x={-MAIN_WIDTH / 2}
                y={-g.half}
                width={MAIN_WIDTH}
                height={g.half * 2}
                fill="url(#map-veil-v)"
              />
              <text className="map-gt is-left" x={12} y={5}>
                {g.count}
                <tspan className="map-gt__words">{` commit${g.count === 1 ? "" : "s"}`}</tspan>
              </text>
            </>
          ) : (
            <>
              <rect
                className="map-veil"
                x={-g.half}
                y={-MAIN_WIDTH / 2}
                width={g.half * 2}
                height={MAIN_WIDTH}
                fill="url(#map-veil-h)"
              />
              <rect className="map-gh" x={-g.half} y={-10} width={g.half * 2} height={34} />
              <text className="map-gt" y={20}>
                {g.count}
              </text>
            </>
          )}
        </g>
      ))}

      {layout.tracks.map((t) => {
        const place = placesById.get(t.placeId);
        const color = trackColor(place);
        const dimmed = !!focusLit?.focused && !focusLit.litPlaceIds.has(t.placeId);
        const forkR = t.baseId && !layout.vertical ? 4 : t.baseId && layout.vertical && t.x > 40 ? 4 : 5;
        return (
          <g key={`trk:${t.placeId}`}>
            <g
              className={`map-track${t.finished ? " is-finished" : ""}${dimmed ? " is-dimmed" : ""}`}
              data-place-of={t.placeId}
              data-main={place ? `main:${place.projectId}` : undefined}
              data-base={t.baseId ?? undefined}
              data-x={t.x}
              data-y={t.y}
              style={{ ["--c" as string]: color }}
              transform={`translate(${t.x} ${t.y})`}
            >
              <path className="map-halo" d={t.d} />
              <path className="map-halo" d={t.aheadD} />
              <path className="map-track__sol" d={t.d} pathLength={1} stroke={color} />
              <path className={`map-track__ahead${workingPlaces.has(t.placeId) ? " is-run" : ""}`} d={t.aheadD} stroke={color} />
              {t.ticks.map((tx) => (
                <circle key={tx} cx={tx} cy={t.h} r={3.6} fill={color} />
              ))}
            </g>
            <circle className="map-fork" cx={t.x} cy={t.y} r={forkR} />
          </g>
        );
      })}

      {layout.groups.map((g) => {
        const stroke =
          g.kind === "done"
            ? "var(--pr-merged)"
            : g.kind === "vibe"
              ? vibeColorCss((placesById.get(g.groupId) as MapGroup | undefined)?.icon)
              : "var(--map-track, var(--fg-muted))";
        return (
          <g key={`gtrk:${g.groupId}`} className="map-track" data-key={`o:${g.groupId}`} transform={`translate(${g.x} ${g.cy})`}>
            <path className="map-halo" d={g.trackD} />
            <path d={g.trackD} stroke={stroke} />
            <path className="map-track__gap2" d={g.gapD} stroke={stroke} />
          </g>
        );
      })}
    </svg>
  );
}
