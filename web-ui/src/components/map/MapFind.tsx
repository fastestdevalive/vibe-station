import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { GitBranch, X } from "lucide-react";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import type { MapAgent, MapPlace, MapScene } from "./model/types";

export type MapFindItem =
  | { kind: "agent"; id: string; label: string; sub: string; agent: MapAgent }
  | { kind: "branch"; id: string; label: string; sub: string; place: MapPlace };

interface MapFindProps {
  scene: MapScene;
  onSelect: (item: MapFindItem) => void;
  onClose: () => void;
}

export function MapFind({ scene, onSelect, onClose }: MapFindProps) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Closed by the keyboard or a pick, focus goes back to where it came from (the map's keys work again).
  const [from] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      if (from?.isConnected && from !== document.body) from.focus({ preventScroll: true });
    };
  }, [from]);

  const items = useMemo<MapFindItem[]>(() => {
    const placeNameById = new Map<string, string>();
    const branches: MapPlace[] = [];
    for (const line of scene.lines) {
      for (const p of line.places) {
        placeNameById.set(p.id, p.name);
        if (p.kind === "worktree") branches.push(p);
      }
    }
    for (const g of scene.groups) placeNameById.set(g.id, g.name);

    const all: MapFindItem[] = [
      ...scene.allAgents.map((agent) => ({
        kind: "agent" as const,
        id: agent.id,
        label: agent.name,
        sub: placeNameById.get(agent.placeId) ?? "",
        agent,
      })),
      ...branches.map((place) => ({
        kind: "branch" as const,
        id: place.id,
        label: place.name,
        sub: place.branch ?? "",
        place,
      })),
    ];

    const q = query.trim().toLowerCase();
    if (!q) return all;
    return all.filter((item) => `${item.label} ${item.sub}`.toLowerCase().includes(q));
  }, [scene, query]);

  const clampedIdx = Math.min(activeIdx, Math.max(0, items.length - 1));
  const listId = useId();
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [clampedIdx]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => Math.min(items.length - 1, i + 1));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (e.key === "Enter" && items[clampedIdx]) {
      e.preventDefault();
      onSelect(items[clampedIdx]!);
    }
  };

  return (
    <div className="map-find-backdrop" onClick={onClose}>
      <div
        className="map-find"
        role="dialog"
        aria-label="Find on map"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="map-find__head">
          <input
            ref={inputRef}
            type="text"
            className="input map-find__input"
            placeholder="Find an agent or branch…"
            aria-label="Find an agent or branch"
            aria-controls={listId}
            aria-activedescendant={items[clampedIdx] ? `${listId}-${clampedIdx}` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
          />
          <button type="button" className="icon-btn" aria-label="Close find" onClick={onClose}>
            <X size={14} aria-hidden />
          </button>
        </div>
        <div ref={listRef} id={listId} className="map-find__list" role="listbox">
          {items.length === 0 ? (
            <div className="map-find__empty">No matching agent or branch.</div>
          ) : (
            items.map((item, idx) => (
              <button
                key={`${item.kind}:${item.id}`}
                id={`${listId}-${idx}`}
                type="button"
                role="option"
                aria-selected={idx === clampedIdx}
                className={`map-find__item${idx === clampedIdx ? " is-active" : ""}`}
                onClick={() => onSelect(item)}
              >
                {item.kind === "agent" ? (
                  <SessionHarnessIcon session={item.agent.session} size={14} />
                ) : (
                  <GitBranch size={14} aria-hidden />
                )}
                <span className="map-find__label">{item.label}</span>
                {item.sub ? <span className="map-find__sub">{item.sub}</span> : null}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
