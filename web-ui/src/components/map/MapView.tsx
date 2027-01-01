import { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from "react";
import type { ApiInstance } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { draftRowHref } from "@/components/sidebar/useSidebarData";
import { baseKey, type BaseRef } from "@/lib/baseLayout";
import { baseOfSession, navigateTo, pathForBase } from "@/lib/baseRoutes";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { mapKeyForBase, useMapViewStore, type MapCamera } from "@/store/mapViewStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { fitBox, homeCamera } from "./camera/camera";
import { frameTree } from "./camera/frame";
import { usePendingPane } from "./usePendingPane";
import { useMapViewport } from "./camera/useMapViewport";
import { useMergeHold } from "./motion/mergeEffect";
import { canAnimate } from "./motion/tween";
import { computeFocusLit, frameOfFocus, keepAgentChainBox } from "./camera/focus";
import { createLayoutMemory, layoutPlace } from "./layout";
import { relations, routeArrows } from "./routing/arrows";
import { MapAgentPane } from "./MapAgentPane";
import { MapCanvas } from "./MapCanvas";
import { MapFind, type MapFindItem } from "./MapFind";
import { setShownAgents } from "./openFromMap";
import { MapTools } from "./MapTools";
import { clampWidth } from "./useMapPaneSize";
import { MapTopBar } from "./MapTopBar";
import { usePaneSlide, type Size } from "./motion/usePaneSlide";
import { groupNeedYou } from "./model/needYou";
import { buildMapScene, projectsInScope, scopeForBase } from "./model/scope";
import type { MapAgent, MapLayout, MapScene, MapScope } from "./model/types";
import { useMapData } from "./model/useMapData";

function layoutSignature(
  scene: MapScene,
  scope: MapScope,
  narrow: boolean,
  viewport: { w: number; h: number },
): string {
  const lines = scene.lines.map((l) => ({
    id: l.projectId,
    noGit: l.noGit,
    places: l.places.map((p) => [
      p.id,
      p.baseId,
      p.ahead,
      p.behind,
      p.name,
      p.pr?.state ?? null,
      p.finished,
      p.terminals,
      p.drafts,
      p.gitKnown,
      p.gitError,
    ]),
    agents: l.agents.map((a) => [a.id, a.name, a.placeId, a.dir, a.needsYou, a.parentId]),
  }));
  const groups = scene.groups.map((g) => ({
    id: g.id,
    kind: g.kind,
    name: g.name,
    agents: g.agents.map((a) => [a.id, a.name, a.placeId, a.dir, a.needsYou, a.parentId]),
  }));
  return JSON.stringify({ scopeKey: scope.key, narrow, viewport, lines, groups });
}

interface MapViewProps {
  api: ApiInstance;
  base: BaseRef;
  isMobile: boolean;
  /** On the way out: give the agent's pane back to Tabs but keep the room it took, so nothing on the map moves. */
  leaving?: boolean;
}

export function MapView({ api, base, isMobile, leaving = false }: MapViewProps) {
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const spaces = useSpacesStore((s) => s.spaces);
  const vibes = useVibesStore((s) => s.vibes);

  const mapKey = mapKeyForBase(base, worktrees);
  const storedId = useMapViewStore((s) => s.selectedByMap[mapKey] ?? null);
  const storedFocusKey = useMapViewStore((s) => s.focusByMap[mapKey] ?? null);
  const wholeProject = useMapViewStore((s) => !!s.wholeProjectByMap[mapKey]);
  const showMerged = useMapViewStore((s) => s.showMerged);
  const paneWidth = useMapViewStore((s) => s.paneWidth);
  const setShowMerged = useMapViewStore((s) => s.setShowMerged);
  const setFocusKey = useMapViewStore((s) => s.setFocusKey);
  const setKeptAgent = useMapViewStore((s) => s.setKeptAgent);
  const setWholeProject = useMapViewStore((s) => s.setWholeProject);
  const setView = useMapViewStore((s) => s.setView);

  const { selectedId, opening, committed, commitPane, pickPane, closePane } = usePendingPane({ base, mapKey, storedId, isMobile, leaving });

  const [findOpen, setFindOpen] = useState(false);
  const zoomPctRef = useRef<HTMLSpanElement | null>(null);

  const scope = useMemo(() => scopeForBase(base, worktrees), [base, worktrees]);
  const projectIds = useMemo(
    () => projectsInScope(scope, worktrees, sessions, spaces),
    [scope, worktrees, sessions, spaces],
  );
  const { gitByProject, settled, refresh } = useMapData(api, projectIds);
  // Drawn once with real data and a real size: from here on the camera only glides.
  const liveRef = useRef(false);
  // A PR seen turning merged: its branch stays until the map has played the merge.
  const merge = useMergeHold({ mapKey, worktrees, sessions, play: liveRef.current && canAnimate(), leaving });
  // The other branches' "behind" comes from git: asked once a merge is on main (at once when it is not played).
  const onMain = merge.merges.filter((m) => !merge.holding.has(m.id) || merge.landed.has(m.id)).length;
  useEffect(() => {
    if (onMain) refresh();
  }, [onMain, refresh]);

  const scene = useMemo(
    () =>
      buildMapScene({
        scope,
        projects,
        worktrees,
        sessions,
        sessionStates,
        gitByProject,
        spaces,
        vibes,
        showMerged,
        wholeProject,
        justMergedWorktreeIds: merge.merged,
        mergingWorktreeIds: merge.holding,
      }),
    [scope, projects, worktrees, sessions, sessionStates, gitByProject, spaces, vibes, showMerged, wholeProject, merge.merged, merge.holding],
  );

  const { canvasWrapRef, cameraRef, viewport, setViewport, room, measured, followRef, settledRef, coveredRef, rereadRef } =
    useMapViewport(liveRef);

  const memoryRef = useRef(createLayoutMemory());
  const gitLoaded = projectIds.every((id) => settled.has(id));
  const projectNames = useMemo(
    () => Object.fromEntries(projects.map((p) => [p.id, p.name])),
    [projects],
  );
  const layoutSig = useMemo(
    () => `${layoutSignature(scene, scope, isMobile, room)}|${gitLoaded ? 1 : 0}`,
    [scene, scope, isMobile, room, gitLoaded],
  );
  const layoutCacheRef = useRef<{ sig: string; layout: MapLayout } | null>(null);
  const placed = useMemo(() => {
    if (layoutCacheRef.current?.sig === layoutSig) {
      return layoutCacheRef.current.layout;
    }
    const memory = gitLoaded ? memoryRef.current : createLayoutMemory();
    const next = layoutPlace(scene, scope, { narrow: isMobile, viewport: room, memory }, projectNames);
    layoutCacheRef.current = { sig: layoutSig, layout: next };
    return next;
  }, [layoutSig, projectNames, gitLoaded]);
  const rel = useMemo(
    () => relations(scene.allAgents, { sessions, projects, worktrees, vibes }),
    [scene, sessions, projects, worktrees, vibes],
  );
  const arrows = useMemo(() => routeArrows(placed, rel, { narrow: placed.vertical }), [placed, rel]);
  // What every framing fits: the tree and the signs of leads it does not draw.
  const layout = useMemo(() => (arrows.box === placed.box ? placed : { ...placed, box: arrows.box }), [placed, arrows.box]);
  const focusLit = useMemo(
    () => computeFocusLit(scene, scope, wholeProject),
    [scene, scope, wholeProject],
  );

  const baseFocusKey = `${scope.key}|${scope.focus?.worktreeId ?? ""}|${scope.focus?.dir ?? ""}`;
  const focusKey =
    scope.kind === "project"
      ? wholeProject
        ? `${scope.key}|whole`
        : scope.focus
          ? baseFocusKey
          : null
      : null;
  const framedUnmovedRef = useRef(false);
  const lastFramedRef = useRef<{ layout: MapLayout; viewport: { w: number; h: number } } | null>(null);
  const mountedMapKeyRef = useRef<string | null>(null);
  const skipFocusOnceRef = useRef(false);
  const lastWholeFitRef = useRef<{ mapKey: string; box: MapLayout["box"]; viewport: { w: number; h: number }; isMobile: boolean; openId: string | null } | null>(null);

  const slidingRef = useRef(false);

  const resolvedSelectedId = selectedId ? resolveSupersededChain(selectedId, sessions) : null;
  const selectedSession = resolvedSelectedId
    ? sessions.find((s) => s.id === resolvedSelectedId && !s.archivedAt)
    : undefined;
  const showPane = !(isMobile && base.kind === "vibe") && !!resolvedSelectedId && !!selectedSession;

  /** The agent open beside the map, which a cropped whole project keeps in view. */
  const openId = showPane ? resolvedSelectedId : null;

  useLayoutEffect(() => {
    const covered = isMobile && showPane;
    if (coveredRef.current === covered) return;
    coveredRef.current = covered;
    if (!covered) rereadRef.current();
  }, [isMobile, showPane, coveredRef, rereadRef]);

  useEffect(() => {
    const cam = cameraRef.current;
    if (!cam) return;
    const isInitialMount = mountedMapKeyRef.current !== mapKey;
    mountedMapKeyRef.current = mapKey;

    if (wholeProject) {
      framedUnmovedRef.current = false;
      if (!measured) return;
      const prevFit = lastWholeFitRef.current;
      const changed =
        !prevFit ||
        prevFit.mapKey !== mapKey ||
        prevFit.box !== layout.box ||
        prevFit.viewport.w !== viewport.w ||
        prevFit.viewport.h !== viewport.h ||
        prevFit.isMobile !== isMobile ||
        prevFit.openId !== openId;
      if (focusKey !== storedFocusKey) {
        setFocusKey(mapKey, focusKey);
        const target = frameTree(layout, scene, viewport, isMobile, openId);
        lastWholeFitRef.current = { mapKey, box: layout.box, viewport, isMobile, openId };
        if (isInitialMount) cam.jumpTo(target.x, target.y, target.z, false);
        else cam.glideTo(target.x, target.y, target.z, false);
      } else if (changed && !slidingRef.current) {
        lastWholeFitRef.current = { mapKey, box: layout.box, viewport, isMobile, openId };
        const target = frameTree(layout, scene, viewport, isMobile, openId);
        if (liveRef.current) cam.glideTo(target.x, target.y, target.z, false);
        else cam.jumpTo(target.x, target.y, target.z, false);
      }
      return;
    }
    lastWholeFitRef.current = null;

    if (skipFocusOnceRef.current) {
      skipFocusOnceRef.current = false;
      if (focusKey !== storedFocusKey) setFocusKey(mapKey, focusKey);
      return;
    }

    if (focusKey !== storedFocusKey) {
      setFocusKey(mapKey, focusKey);
      if (scope.kind === "project" && scope.focus) {
        const target = frameOfFocus(layout, scene, scope, viewport, isMobile);
        if (target) {
          if (isInitialMount) cam.jumpTo(target.x, target.y, target.z);
          else cam.glideTo(target.x, target.y, target.z);
          framedUnmovedRef.current = true;
          lastFramedRef.current = { layout, viewport };
        }
      } else {
        framedUnmovedRef.current = false;
        const home = homeCamera(layout.box, viewport, isMobile, scope.kind);
        if (isInitialMount) cam.jumpTo(home.x, home.y, home.z, true);
        else cam.glideTo(home.x, home.y, home.z, true);
      }
      return;
    }

    if (
      !slidingRef.current &&
      framedUnmovedRef.current &&
      scope.kind === "project" &&
      scope.focus &&
      (lastFramedRef.current?.layout !== layout || lastFramedRef.current?.viewport !== viewport)
    ) {
      const target = frameOfFocus(layout, scene, scope, viewport, isMobile);
      if (target) {
        if (liveRef.current) cam.glideTo(target.x, target.y, target.z);
        else cam.jumpTo(target.x, target.y, target.z);
      }
      lastFramedRef.current = { layout, viewport };
    }
  }, [measured, mapKey, focusKey, storedFocusKey, setFocusKey, layout, scene, scope, viewport, isMobile, wholeProject, openId, cameraRef]);

  const activeVibe = useMemo(
    () => (scope.kind === "vibe" ? vibes.find((v) => v.id === scope.id) : undefined),
    [scope.kind, scope.id, vibes],
  );

  followRef.current = () =>
    !!cameraRef.current?.getCamera().home || wholeProject || framedUnmovedRef.current || showPane;
  // The same choices, in the same order, as the effects that frame the camera once the new size is read.
  settledRef.current = (from, startW, size, roomW) => {
    const grown = layoutPlace(
      scene,
      scope,
      { narrow: isMobile, viewport: { w: roomW, h: size.h }, memory: structuredClone(memoryRef.current) },
      projectNames,
    );
    const end = { ...grown, box: routeArrows(grown, rel, { narrow: grown.vertical }).box };
    if (wholeProject) return frameTree(end, scene, size, isMobile, openId);
    const framed = from.home
      ? homeCamera(end.box, size, isMobile, scope.kind)
      : framedUnmovedRef.current && scope.kind === "project" && scope.focus
        ? frameOfFocus(end, scene, scope, size, isMobile)
        : null;
    const next = framed ?? { ...from, x: from.x + (size.w - startW) / 2 };
    return (openId ? keepAgentChainBox(end, scene, openId, next, size, isMobile, false) : null) ?? next;
  };

  const focusTargetRef = useRef<MapCamera | null>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setShownAgents(mapKey, scene.allAgents.map((a) => a.id));
    return () => setShownAgents(mapKey, null);
  }, [mapKey, scene.allAgents]);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    };
  }, []);

  const lastKeptRef = useRef<{ id: string; w: number } | null>(null);
  const keptInitMapKeyRef = useRef<string | null>(null);
  // The camera before the pane opened, to go back to if nothing else has moved it since.
  const beforePaneRef = useRef<MapCamera | null>(null);
  useEffect(() => {
    if (!measured || slidingRef.current) return;
    if (!showPane || !resolvedSelectedId) {
      lastKeptRef.current = null;
      beforePaneRef.current = null;
      if (!selectedId) setKeptAgent(mapKey, null);
      return;
    }
    // "Whole project" owns the camera. Note the selection as already in view, so leaving the mode moves nothing.
    if (wholeProject) {
      lastKeptRef.current = { id: resolvedSelectedId, w: viewport.w };
      keptInitMapKeyRef.current = mapKey;
      setKeptAgent(mapKey, resolvedSelectedId);
      return;
    }
    if (keptInitMapKeyRef.current !== mapKey) {
      keptInitMapKeyRef.current = mapKey;
      const store = useMapViewStore.getState();
      if (store.cameraByMap[mapKey] && store.keptByMap[mapKey] === resolvedSelectedId) {
        lastKeptRef.current = { id: resolvedSelectedId, w: viewport.w };
        return;
      }
    }
    const prev = lastKeptRef.current;
    if (prev && prev.id === resolvedSelectedId && prev.w === viewport.w) return;
    lastKeptRef.current = { id: resolvedSelectedId, w: viewport.w };
    setKeptAgent(mapKey, resolvedSelectedId);
    const cam = cameraRef.current;
    if (!cam) return;
    const targetBase = focusTargetRef.current;
    const next = keepAgentChainBox(
      layout,
      scene,
      resolvedSelectedId,
      targetBase ?? cam.getCamera(),
      viewport,
      isMobile,
      !!targetBase,
    );
    if (next) {
      framedUnmovedRef.current = false;
      // Moved for another agent: there is no single place to go back to on close.
      if (prev) beforePaneRef.current = null;
      if (liveRef.current) cam.glideTo(next.x, next.y, next.z);
      else cam.jumpTo(next.x, next.y, next.z, false);
    } else if (targetBase) {
      framedUnmovedRef.current = false;
      cam.glideTo(targetBase.x, targetBase.y, targetBase.z);
    }
  }, [measured, wholeProject, mapKey, showPane, selectedId, resolvedSelectedId, viewport, layout, scene, isMobile, setKeptAgent, committed, cameraRef]);

  useEffect(() => {
    if (measured && gitLoaded) liveRef.current = true;
  }, [measured, gitLoaded, viewport]);

  const slotRef = useRef<HTMLDivElement>(null);
  /** Where the camera goes as the pane slides, for a canvas of `size`; recorded so no effect moves it again. */
  const slideTarget = (size: Size, opening: boolean): MapCamera | null => {
    const cam = cameraRef.current;
    if (!cam) return null;
    const now = { ...cam.getCamera() };
    setViewport(size);
    if (wholeProject) {
      const open = opening ? resolvedSelectedId : null;
      lastWholeFitRef.current = { mapKey, box: layout.box, viewport: size, isMobile, openId: open };
      lastKeptRef.current = open ? { id: open, w: size.w } : null;
      return frameTree(layout, scene, size, isMobile, open);
    }
    if (opening && resolvedSelectedId) {
      const from = beforePaneRef.current ?? now;
      beforePaneRef.current = from;
      lastKeptRef.current = { id: resolvedSelectedId, w: size.w };
      setKeptAgent(mapKey, resolvedSelectedId);
      const next = keepAgentChainBox(layout, scene, resolvedSelectedId, from, size, isMobile, false);
      if (next) framedUnmovedRef.current = false;
      return next ?? from;
    }
    lastKeptRef.current = null;
    setKeptAgent(mapKey, null);
    const back = beforePaneRef.current;
    beforePaneRef.current = null;
    if (back) return back;
    if (framedUnmovedRef.current && scope.kind === "project" && scope.focus) {
      lastFramedRef.current = { layout, viewport: size };
      return frameOfFocus(layout, scene, scope, size, isMobile) ?? now;
    }
    return now;
  };
  const slide = usePaneSlide({
    open: showPane,
    paneId: resolvedSelectedId,
    frozen: leaving,
    live: () => measured,
    exists: (id) => sessions.some((s) => s.id === id && !s.archivedAt),
    slotRef,
    canvasRef: canvasWrapRef,
    cameraRef,
    sliding: slidingRef,
    target: slideTarget,
    onEnd: commitPane,
  });
  const paneId = slide.paneId;
  const paneSession = paneId ? sessions.find((s) => s.id === paneId && !s.archivedAt) : undefined;

  const focusPoint = useCallback(
    (x: number, y: number) => {
      if (wholeProject) return;
      framedUnmovedRef.current = false;
      beforePaneRef.current = null;
      const cam = cameraRef.current;
      if (!cam) return;
      const z = Math.max(cam.getCamera().z, isMobile ? 0.7 : 0.55);
      const target: MapCamera = { x: viewport.w / 2 - x * z, y: viewport.h / 2 - y * z, z, home: false };
      focusTargetRef.current = target;
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      focusTimerRef.current = setTimeout(() => {
        focusTargetRef.current = null;
        focusTimerRef.current = null;
      }, 400);
      cam.glideTo(target.x, target.y, target.z);
    },
    [isMobile, viewport, wholeProject, cameraRef],
  );

  const handleSelectAgent = useCallback(
    (agent: MapAgent) => {
      if (agent.session.state === "drafting") {
        navigateTo(draftRowHref(agent.session));
        return;
      }
      if (isMobile && base.kind === "vibe") {
        if (agent.session.vibeId === base.id) {
          setView(baseKey(base), "tabs");
          navigateTo(pathForBase(base, agent.id));
        } else {
          const dest = baseOfSession(agent.session);
          if (dest) {
            setView(baseKey(dest), "tabs");
            navigateTo(pathForBase(dest, agent.id));
          }
        }
        return;
      }
      pickPane(agent.id);
    },
    [isMobile, base, mapKey, pickPane, setView],
  );

  const handleResizeStart = useCallback(() => {
    // The camera stays where it is while the edge is dragged; only a hidden agent brings it along afterwards.
    framedUnmovedRef.current = false;
    beforePaneRef.current = null;
  }, []);
  const handleUserMove = useCallback(() => {
    framedUnmovedRef.current = false;
    beforePaneRef.current = null;
    focusTargetRef.current = null;
    if (focusTimerRef.current) {
      clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
    if (useMapViewStore.getState().wholeProjectByMap[mapKey]) {
      skipFocusOnceRef.current = true;
      useMapViewStore.getState().setWholeProject(mapKey, false);
    }
  }, [mapKey]);
  const openFind = useCallback(() => setFindOpen(true), []);
  const handleZoomIn = useCallback(() => cameraRef.current?.zoomIn(), [cameraRef]);
  const handleZoomOut = useCallback(() => cameraRef.current?.zoomOut(), [cameraRef]);
  const handleFit = useCallback(() => {
    beforePaneRef.current = null;
    // An explicit camera choice: a later resize must not re-frame the focused place over it.
    framedUnmovedRef.current = false;
    focusTargetRef.current = null;
    const target = frameTree(layout, scene, viewport, isMobile, openId);
    cameraRef.current?.glideTo(target.x, target.y, target.z);
  }, [layout, scene, viewport, isMobile, openId, cameraRef]);

  const needYou = useMemo(
    () => groupNeedYou(scene.allAgents, { worktrees, projects, vibes, sessions }),
    [scene, worktrees, projects, vibes, sessions],
  );
  const handlePickNeedy = (agent: MapAgent) => {
    const node = layout.nodes[agent.id];
    if (node) focusPoint(node.x, node.y);
    handleSelectAgent(agent);
  };
  /** A worktree heading: its branch in view; one not drawn as a branch (merged, another project), its agents. */
  const handlePickNeedyWorktree = (worktreeId: string, agentIds: string[]) => {
    const box = layout.bounds[worktreeId];
    if (!box) {
      const nodes = agentIds.flatMap((id) => layout.nodes[id] ?? []);
      if (nodes.length > 0) {
        focusPoint(nodes.reduce((n, p) => n + p.x, 0) / nodes.length, nodes.reduce((n, p) => n + p.y, 0) / nodes.length);
      }
      return;
    }
    // "Whole project" owns the camera.
    if (wholeProject) return;
    framedUnmovedRef.current = false;
    beforePaneRef.current = null;
    const target = fitBox(box, viewport, isMobile);
    cameraRef.current?.glideTo(target.x, target.y, target.z);
  };

  const handleFindSelect = (item: MapFindItem) => {
    setFindOpen(false);
    if (item.kind === "agent") {
      const node = layout.nodes[item.id];
      if (node) focusPoint(node.x, node.y);
      handleSelectAgent(item.agent);
      return;
    }
    const b = layout.bounds[item.id];
    if (b) focusPoint((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
  };

  return (
    <div className="map-view">
      <div className="map-main-col">
        <MapTopBar
          canWholeProject={scope.kind === "project"}
          wholeProject={wholeProject}
          onToggleWholeProject={() => {
            if (wholeProject && !scope.focus) {
              skipFocusOnceRef.current = true;
            }
            setWholeProject(mapKey, !wholeProject);
          }}
          needYou={needYou}
          onPickAgent={handlePickNeedy}
          onPickWorktree={handlePickNeedyWorktree}
          onOpenFind={() => setFindOpen(true)}
          showMergedToggle={scope.kind === "project"}
          showMerged={showMerged}
          finishedCount={scene.finishedCount}
          onToggleMerged={() => setShowMerged(!showMerged)}
          isMobile={isMobile}
          paneOpen={showPane}
        />
        <div className="map-body" ref={canvasWrapRef}>
          <MapCanvas
            api={api}
            currentBase={base}
            mapKey={mapKey}
            scopeKind={scope.kind}
            scene={scene}
            layout={layout}
            relations={rel}
            merges={merge.merges}
            merging={merge.holding}
            onMergeEnd={merge.release}
            landed={merge.landed}
            onMergeLand={merge.land}
            arrows={arrows}
            viewport={viewport}
            resolvedSelectedId={resolvedSelectedId}
            focusLit={focusLit}
            vibe={activeVibe}
            onSelectAgent={handleSelectAgent}
            cameraRef={cameraRef}
            zoomPctRef={zoomPctRef}
            onUserMove={handleUserMove}
            onFind={openFind}
            onFit={handleFit}
            live={measured && gitLoaded}
          />
          <MapTools
            zoomPctRef={zoomPctRef}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onFit={handleFit}
          />
          {findOpen ? (
            <MapFind scene={scene} onSelect={handleFindSelect} onClose={() => setFindOpen(false)} />
          ) : null}
        </div>
      </div>
      {leaving ? (
        showPane && !isMobile ? <div className="map-pane" style={{ width: clampWidth(paneWidth) }} /> : null
      ) : (
        // Draws no box of its own except while the pane slides (motion/usePaneSlide.ts).
        <div ref={slotRef} className="map-slot">
          {paneId && paneSession ? (
            <MapAgentPane
              base={base}
              session={paneSession}
              sessionId={paneId}
              isMobile={isMobile}
              shell={opening}
              onClose={closePane}
              onResizeStart={handleResizeStart}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
