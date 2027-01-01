import { PANE_MOVE } from "@/lib/paneGlide";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { motionTokens } from "@/components/chat/motion/motionTokens";
import { Maximize2, Minimize2, PanelTop, X } from "lucide-react";
import type { Session } from "@/api/types";
import { openFindForSession } from "@/components/chat/find/findRegistry";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { publishMapAgentPane, type AgentPane, type AgentPaneActions } from "@/components/layout/agentPanes";
import { PaneOutlet } from "@/components/layout/paneOutlets";
import { ActionsHost } from "@/components/layout/TopActionsSlot";
import { HOST_PRIORITY } from "@/context/TopActionsContext";
import { useServerStore } from "@/hooks/useServerStore";
import type { BaseRef } from "@/lib/baseLayout";
import { sessionLabel } from "@/lib/sessionLabel";
import { canAnimate } from "./motion/tween";
import { leaveMapForAgent } from "./openFromMap";
import { useMapPaneSize } from "./useMapPaneSize";

interface MapAgentPaneProps {
  base: BaseRef;
  session: Session | undefined;
  sessionId: string;
  isMobile: boolean;
  onClose: () => void;
  /** Still sliding in: the box, a name and a close button. The chat and its bar come when it has arrived. */
  shell?: boolean;
  /** The user started dragging the pane's edge. */
  onResizeStart?: () => void;
}

export function MapAgentPane({ base, session, sessionId, isMobile, onClose, onResizeStart, shell = false }: MapAgentPaneProps) {
  const name = session ? sessionLabel(session) : sessionId;
  const [fullscreen, setFullscreen] = useState(false);
  const { width, handleProps } = useMapPaneSize({ terminal: session?.channel !== "json", onStart: onResizeStart });
  const paneRef = useRef<HTMLElement>(null);
  const spaceRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Fullscreen takes its final size at once (one terminal resize) and is uncovered, or covered, over the slide's time.
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const unclipRef = useRef<DOMRect | null>(null);
  const clipTo = (r: DOMRect) => {
    const f = paneRef.current!.getBoundingClientRect();
    return `inset(${r.top - f.top}px ${f.right - r.right}px ${f.bottom - r.bottom}px ${r.left - f.left}px)`;
  };
  const toggleFullscreen = () => {
    const pane = paneRef.current;
    if (!pane?.animate || !canAnimate()) {
      setFullscreen((v) => !v);
      return;
    }
    if (!fullscreenRef.current) {
      unclipRef.current = pane.getBoundingClientRect();
      setFullscreen(true);
      return;
    }
    const space = spaceRef.current?.getBoundingClientRect();
    if (!space) return setFullscreen(false);
    const out = pane.animate([{ clipPath: "inset(0px)" }, { clipPath: clipTo(space) }], { ...PANE_MOVE, fill: "forwards" });
    out.onfinish = () => {
      // In place before the clip is dropped, or the whole screen shows for a frame.
      flushSync(() => setFullscreen(false));
      out.cancel();
    };
  };
  const toggleRef = useRef(toggleFullscreen);
  toggleRef.current = toggleFullscreen;
  useLayoutEffect(() => {
    const from = unclipRef.current;
    unclipRef.current = null;
    if (fullscreen && from) paneRef.current?.animate([{ clipPath: clipTo(from) }, { clipPath: "inset(0px)" }], PANE_MOVE);
  }, [fullscreen]);

  // Another agent in the same pane: its content fades in.
  const shownSession = useRef(sessionId);
  useLayoutEffect(() => {
    if (shownSession.current === sessionId) return;
    shownSession.current = sessionId;
    if (canAnimate()) bodyRef.current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: motionTokens().durReply });
  }, [sessionId]);
  // The chat, once the pane has arrived: it fades in.
  const wasShell = useRef(shell);
  useLayoutEffect(() => {
    if (wasShell.current === shell) return;
    wasShell.current = shell;
    if (!shell && canAnimate()) bodyRef.current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: motionTokens().durReply });
  }, [shell]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (shell) return;
    const pane: AgentPane = {
      base,
      groupId: "map",
      tab: { id: `agent:${sessionId}`, kind: "agent", sessionId },
      dismiss: "close",
      reserve: !isMobile && !fullscreen,
      atTop: true,
      fullscreen: fullscreen && !isMobile,
      quiet: false,
      inMap: true,
    };
    const actions: AgentPaneActions = {
      dismiss: () => onCloseRef.current(),
      ...(isMobile ? {} : { toggleFullscreen: () => toggleRef.current() }),
      tabMenu: () => [{ label: "Open in Tabs", onSelect: () => void leaveMapForAgent(base) }],
      // A narrow bar has no Find button: the menu always offers it for a chat.
      paneItems: () => [
        ...(useServerStore.getState().sessions.find((s) => s.id === sessionId)?.channel === "json"
          ? [{ label: "Find in chat", onSelect: () => openFindForSession(sessionId) }]
          : []),
        { label: "Open in Tabs", onSelect: () => void leaveMapForAgent(base) },
      ],
      addable: () => [],
      addAgent: () => {},
      newAgent: () => {},
      openInTabs: () => void leaveMapForAgent(base),
    };
    publishMapAgentPane({ sessionId, pane, actions });
  }, [base, sessionId, isMobile, fullscreen, shell]);

  useEffect(() => {
    return () => publishMapAgentPane(null);
  }, []);

  // Only a terminal or draft-less/unloaded session has no AgentBar and needs fallback controls.
  const hasAgentBar = !!session && session.type === "agent" && session.state !== "drafting";

  const cls = [
    "map-pane",
    isMobile ? "map-pane--mobile" : "",
    fullscreen && !isMobile ? "pane-viewport-fullscreen" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
    {/* Holds the pane's place while it is fullscreen, so the map underneath does not move. */}
    {fullscreen && !isMobile ? <div ref={spaceRef} className="map-pane-space" style={{ width }} /> : null}
    <section
      ref={paneRef}
      className={cls}
      data-testid="map-pane"
      aria-label={name}
      style={!isMobile && !fullscreen ? { width } : undefined}
    >
      {!isMobile && !fullscreen ? (
        <div className="map-pane__resize" data-testid="map-pane-resize" {...handleProps} />
      ) : null}
      {shell ? (
        <div className="map-pane__fallback">
          {session ? <SessionHarnessIcon session={session} size={14} /> : null}
          <span className="map-pane__name">{name}</span>
          <button type="button" className="icon-btn" aria-label={`Close ${name}`} data-testid="map-pane-close" onClick={onClose}>
            <X size={14} aria-hidden />
          </button>
        </div>
      ) : !hasAgentBar ? (
        <div className="map-pane__fallback">
          <button
            type="button"
            className="icon-btn"
            aria-label="Open in Tabs"
            title="Open in Tabs"
            data-testid="map-open-in-tabs"
            onClick={() => void leaveMapForAgent(base)}
          >
            <PanelTop size={14} aria-hidden />
          </button>
          {!isMobile ? (
            <button
              type="button"
              className="icon-btn"
              aria-label={fullscreen ? `Exit fullscreen for ${name}` : `Fullscreen ${name}`}
              aria-pressed={fullscreen}
              data-testid="map-pane-fullscreen"
              onClick={() => toggleRef.current()}
            >
              {fullscreen ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn"
            aria-label={`Close ${name}`}
            data-testid="map-pane-close"
            onClick={onClose}
          >
            <X size={14} aria-hidden />
          </button>
          {!isMobile && !fullscreen ? <ActionsHost zone="map" priority={HOST_PRIORITY.canvasToolbar} /> : null}
        </div>
      ) : null}
      <div ref={bodyRef} className="map-pane__body">
        {shell ? null : <PaneOutlet paneKey={`agent:${sessionId}`} priority={1} />}
      </div>
    </section>
    </>
  );
}
