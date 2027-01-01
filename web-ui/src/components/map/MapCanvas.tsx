import { memo, useEffect, useMemo, useRef, type RefObject, useState } from "react";
import type { ApiInstance } from "@/api";
import type { Vibe } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useMapViewStore } from "@/store/mapViewStore";
import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import "@/styles/mapArrows.css";
import type { BaseRef } from "@/lib/baseLayout";
import type { FocusLitState } from "./camera/focus";
import { useCamera, type CameraControls } from "./camera/useCamera";
import type { MapAgent, MapLayout, MapPlace, MapScene, MapScope } from "./model/types";
import { vibeColorCss } from "./model/vibeColor";
import { ReparentDrag, type MenuAt } from "./drag/useReparentDrag";
import { MapMenu } from "./MapMenu";
import { useMapMotion } from "./motion/effects";
import { useMapKeys } from "./useMapKeys";
import type { Merge } from "./motion/mergeEffect";
import { openSessionFromMap } from "./openFromMap";
import { MapArrows } from "./render/MapArrows";
import { MapLabels } from "./render/MapLabels";
import { MapSigns, MapStubs } from "./render/MapSigns";
import { MapStop } from "./render/MapStop";
import { MapTracks } from "./render/MapTracks";
import type { Arrows, Relation } from "./routing/arrows";

const holds = (r: { x: number; y: number; w: number; h: number }, p: { x: number; y: number }) =>
  p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;

interface MapCanvasProps {
  api: ApiInstance;
  currentBase: BaseRef;
  mapKey: string;
  scopeKind: MapScope["kind"];
  scene: MapScene;
  layout: MapLayout;
  /** Who reports to whom, and the lines routed for it (`layout.box` already holds their signs). */
  relations: Relation[];
  arrows: Arrows;
  /** PRs seen turning merged; `merging` are the ones still to be played. */
  merges: Merge[];
  merging: ReadonlySet<string>;
  onMergeEnd: (worktreeId: string) => void;
  landed: ReadonlySet<string>;
  onMergeLand: (worktreeId: string) => void;
  viewport: { w: number; h: number };
  resolvedSelectedId: string | null;
  focusLit: FocusLitState;
  vibe?: Pick<Vibe, "id" | "name" | "icon">;
  onSelectAgent: (agent: MapAgent) => void;
  cameraRef?: React.MutableRefObject<CameraControls | null>;
  zoomPctRef?: RefObject<HTMLSpanElement | null>;
  onUserMove?: () => void;
  onFind?: () => void;
  onFit?: () => void;
  live?: boolean;
}

export const MapCanvas = memo(function MapCanvas({
  api,
  currentBase,
  mapKey,
  scopeKind,
  scene,
  layout,
  relations: rel,
  arrows,
  merges,
  merging,
  onMergeEnd,
  landed,
  onMergeLand,
  viewport,
  resolvedSelectedId,
  focusLit,
  vibe,
  onSelectAgent,
  cameraRef,
  zoomPctRef,
  onUserMove,
  onFind,
  onFit,
  live,
}: MapCanvasProps) {
  const cvRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const movedRef = useRef<(() => void) | null>(null);
  const fxRef = useRef<SVGSVGElement | null>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);

  const controls = useCamera({
    mapKey,
    box: layout.box,
    viewport,
    narrow: layout.vertical,
    scopeKind,
    cvRef,
    worldRef,
    zoomPctRef,
    // Told of every camera frame: the signs at the window's edge follow it.
    onZoomText: () => movedRef.current?.(),
    onUserMove,
    live,
  });
  if (cameraRef) cameraRef.current = controls;
  useMapKeys(cvRef, { layout, viewport, controls, onFind, onFit, onUserMove });
  // Opened from the keyboard, with focus left nowhere (or under the map): the map's keys work at once.
  useEffect(() => {
    const at = document.activeElement;
    if (window.matchMedia?.(MOBILE_QUERY).matches) return;
    if (!at || at === document.body || at.closest("[inert]")) cvRef.current?.focus({ preventScroll: true });
  }, []);

  const placesById = useMemo(() => {
    const map = new Map<string, MapPlace>();
    for (const line of scene.lines) {
      for (const p of line.places) map.set(p.id, p);
    }
    for (const g of scene.groups) map.set(g.id, g);
    return map;
  }, [scene]);

  const groupAgentIds = useMemo(() => {
    const set = new Set<string>();
    for (const g of scene.groups) {
      for (const a of g.agents) set.add(a.id);
    }
    return set;
  }, [scene]);

  const { directCountByPlace, noGitByProject } = useMemo(() => {
    const counts = new Map<string, number>();
    const noGit = new Map<string, boolean>();
    for (const line of scene.lines) {
      noGit.set(line.projectId, line.noGit);
      let n = 0;
      for (const a of line.agents) {
        if (a.placeId === line.mainPlaceId) n++;
      }
      counts.set(line.mainPlaceId, n);
    }
    return { directCountByPlace: counts, noGitByProject: noGit };
  }, [scene]);

  const sessions = useServerStore((s) => s.sessions);
  const showLinks = useMapViewStore((s) => s.showLinks);

  // Parts glide to a new layout; what just happened grows, appears or draws itself.
  useMapMotion(worldRef, fxRef, {
    layout,
    links: arrows.links,
    scene,
    relations: rel,
    mapKey,
    live: !!live,
    merging,
    onMergeEnd,
    landed,
    onMergeLand,
    onFrame: () => movedRef.current?.(),
  });

  const openLead = (leadId: string) => {
    const lead = sessions.find((s) => s.id === leadId);
    if (lead) openSessionFromMap(lead);
  };
  /** A click on a sign at the edge: bring its lead into view. A move of the map by hand. */
  const goTo = (leadId: string) => {
    const node = layout.nodes[leadId];
    if (!node) return;
    onUserMove?.();
    const z = Math.max(controls.getCamera().z, layout.vertical ? 0.7 : 0.55);
    controls.glideTo(viewport.w / 2 - node.x * z, viewport.h / 2 - node.y * z, z);
  };

  const pitch = layout.vertical ? 80 : 122;
  const vibeColor = vibe ? vibeColorCss(vibe.icon) : undefined;

  return (
    <div ref={cvRef} tabIndex={0} role="group" aria-label="Map" className={`map-cv${layout.vertical ? " is-narrow" : ""}${showLinks ? "" : " is-nolinks"}`}>
      <div ref={worldRef} className={`map-world${focusLit.focused ? " has-focus" : ""}`}>
        <MapTracks layout={layout} merges={merges} merging={merging} landed={landed} placesById={placesById} agents={scene.allAgents} focusLit={focusLit} vibeColor={vibeColor} />
        <MapArrows links={arrows.links} focusLit={focusLit} />
        <svg ref={fxRef} className="map-svg-fx" aria-hidden="true" />
        <div className="map-items">
          <MapStubs signs={arrows.signs} onOpen={openLead} />
          <MapLabels
            api={api}
            currentBase={currentBase}
            scopeKind={scopeKind}
            layout={layout}
            placesById={placesById}
            directCountByPlace={directCountByPlace}
            noGitByProject={noGitByProject}
            focusLit={focusLit}
            vibe={vibe}
            vibeColor={vibeColor}
          />
          {scene.allAgents.map((agent) => {
            const node = layout.nodes[agent.id];
            if (!node) return null;
            const place = placesById.get(agent.placeId);
            const outside = groupAgentIds.has(agent.id);
            const isChat = !outside && place?.kind === "vibe";
            const side = layout.vertical && !outside && (place?.kind === "main" || place?.kind === "vibe");
            const dimmed = focusLit.focused && !focusLit.litAgentIds.has(agent.id);
            return (
              <MapStop
                key={agent.id}
                agent={agent}
                placeName={place?.name}
                leadName={rel.find((r) => r.childId === agent.id)?.lead.name}
                pr={place?.pr ?? null}
                x={node.x}
                y={node.y}
                nw={pitch - 6}
                selected={agent.id === resolvedSelectedId}
                finished={!!place?.finished}
                outside={outside}
                side={side}
                isChat={isChat}
                vibeColor={isChat ? vibeColor : undefined}
                dimmed={dimmed}
                inFold={layout.folds.some((f) => holds(f, node))}
                onPlate={layout.directPlates.some((r) => holds(r, node))}
                onSelect={onSelectAgent}
              />
            );
          })}
        </div>
      </div>
      <MapSigns
        cvRef={cvRef}
        getCamera={controls.getCamera}
        layout={layout}
        links={arrows.links}
        relations={rel}
        selectedId={resolvedSelectedId}
        showLinks={showLinks}
        viewport={viewport}
        onGoTo={goTo}
        moved={movedRef}
      />
      <ReparentDrag api={api} cvRef={cvRef} controls={controls} narrow={layout.vertical} onUserMove={onUserMove} onMenu={setMenu} />
      {menu ? (
        <MapMenu
          key={`${menu.agentId}:${menu.x}:${menu.y}`}
          api={api}
          at={menu}
          agents={scene.allAgents}
          mapKey={mapKey}
          currentBase={currentBase}
          mobile={window.matchMedia?.(MOBILE_QUERY).matches ?? false}
          onClose={() => setMenu(null)}
        />
      ) : null}
    </div>
  );
});
