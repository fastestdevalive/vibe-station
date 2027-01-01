/* An agent's menu on the map, and the list its "Reports to…" opens. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link2, PanelTop, Unlink } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { ArtifactPopover } from "@/components/artifacts/ArtifactPopover";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";
import type { BaseRef } from "@/lib/baseLayout";
import { useMapViewStore } from "@/store/mapViewStore";
import { currentLead, leadRefusal } from "./drag/leadRules";
import { setLead } from "./drag/setLead";
import type { MenuAt } from "./drag/useReparentDrag";
import type { MapAgent } from "./model/types";
import { leaveMapForAgent } from "./openFromMap";

interface MapMenuProps {
  api: ApiInstance;
  at: MenuAt;
  /** The agents on the map, in its order. */
  agents: MapAgent[];
  mapKey: string;
  currentBase: BaseRef;
  mobile: boolean;
  onClose: () => void;
}

export function MapMenu({ api, at, agents, mapKey, currentBase, mobile, onClose }: MapMenuProps) {
  const sessions = useServerStore((s) => s.sessions);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const watch = useRef<HTMLElement | null>(at.from);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const agent = sessions.find((s) => s.id === at.agentId);

  /** Those on the map, then the ones of the same projects that cannot lead, so the list says why. */
  const choices = useMemo(() => {
    if (!agent) return [];
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const on = agents.flatMap((a) => byId.get(a.id) ?? []);
    const projects = new Set(on.map((s) => s.projectId));
    const shown = new Set(on.map((s) => s.id));
    const rest = sessions.filter(
      (s) => !shown.has(s.id) && !s.supersededBy && projects.has(s.projectId) && (s.type !== "agent" || s.state === "drafting" || !!s.archivedAt),
    );
    return [...on, ...rest].filter((s) => s.id !== agent.id).map((s) => ({ session: s, why: leadRefusal(agent, s, sessions) }));
  }, [agent, agents, sessions]);

  useEffect(() => {
    if (!picking || mobile) return undefined;
    // After the popover's own focus of its first item.
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(t);
  }, [picking, mobile]);

  if (!agent) return null;
  const lead = currentLead(agent, sessions);
  const close = (refocus: boolean) => {
    onClose();
    if (refocus && at.from.isConnected) at.from.focus();
  };
  const run = (act: () => void) => () => {
    close(true);
    act();
  };
  const hit = choices.filter((c) => sessionLabel(c.session).toLowerCase().includes(query.trim().toLowerCase()));
  const anchor = () => ({ top: at.y, bottom: at.y, left: at.x, right: at.x });

  const row = ({ session, why }: { session: Session; why: ReturnType<typeof leadRefusal> }) => (
    <button
      key={session.id}
      type="button"
      role="menuitem"
      className="rail-menu__item"
      aria-disabled={why ? true : undefined}
      title={why?.text}
      onClick={why ? undefined : run(() => setLead(api, agent.id, session.id))}
    >
      <SessionHarnessIcon session={session} />
      <span className="map-menu__name">{sessionLabel(session)}</span>
      {why ? <span className="map-menu__why">{why.title}</span> : null}
    </button>
  );

  return (
    <ArtifactPopover
      key={picking ? "pick" : "menu"}
      label={picking ? `${sessionLabel(agent)} reports to…` : sessionLabel(agent)}
      mobile={mobile}
      className="rail-menu map-menu"
      width={picking ? 320 : 240}
      height={picking ? 320 : 140}
      maxHeight={picking ? 360 : undefined}
      anchorRect={anchor}
      watchRef={watch}
      onClose={close}
    >
      {picking ? (
        <>
          <input
            ref={inputRef}
            className="map-menu__find"
            placeholder="Find an agent"
            aria-label="Find an agent"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {hit.length ? hit.map(row) : <p className="map-menu__none">No agent with that name.</p>}
        </>
      ) : (
        <>
          <div className="map-menu__head">{sessionLabel(agent)}</div>
          <button
            type="button"
            role="menuitem"
            className="rail-menu__item"
            onClick={run(() => {
              useMapViewStore.getState().select(mapKey, agent.id);
              void leaveMapForAgent(currentBase);
            })}
          >
            <PanelTop size={14} aria-hidden />
            Open in a tab
          </button>
          <div className="rail-menu__sep" />
          <button type="button" role="menuitem" className="rail-menu__item" onClick={() => setPicking(true)}>
            <Link2 size={14} aria-hidden />
            Reports to…
          </button>
          {lead ? (
            <button type="button" role="menuitem" className="rail-menu__item" onClick={run(() => setLead(api, agent.id, null))}>
              <Unlink size={14} aria-hidden />
              <span className="map-menu__name">Stop reporting to {sessionLabel(lead)}</span>
            </button>
          ) : null}
        </>
      )}
    </ArtifactPopover>
  );
}
