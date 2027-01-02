/** The sidebar while on a Vibe: every Vibe, its chats under it. */
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { Session, Vibe } from "@/api/types";
import { RelativeTime } from "@/components/layout/RelativeTime";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { VibeAvatar } from "@/components/vibes/VibeAvatar";
import { baseKey } from "@/lib/baseLayout";
import { parseBasePath, pathForBase } from "@/lib/baseRoutes";
import { frame, selectFromOutside } from "@/components/map/mapNavigation";
import { sessionActivityAt } from "@/lib/sessionActivity";
import { sessionLabel } from "@/lib/sessionLabel";
import { isUnread } from "@/lib/unread";
import { useMapViewStore } from "@/store/mapViewStore";
import { vibeRollup } from "@/store/vibesStore";
import { AgentIcon, RenameInput, SessionMenuButton } from "./AgentRow";
import { Collapse } from "./Collapse";
import { isModifiedClick, pointRect, suppressDoubleClickNavigation, useSidebar } from "./context";
import { requestPaneFlash } from "@/lib/paneFlash";

export const vibeHref = (vibeId: string, sessionId?: string) => pathForBase({ kind: "vibe", id: vibeId, dir: "" }, sessionId);

/** Pinned first; every Vibe shows. */
export function orderVibes(vibes: Vibe[], order: string[] | undefined): Vibe[] {
  const at = new Map((order ?? []).map((id, i) => [id, i]));
  return [...vibes].sort(
    (a, b) => Number(!!b.pinnedAt) - Number(!!a.pinnedAt) || (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity),
  );
}

function ChatRow({ vibe, chat, last }: { vibe: Vibe; chat: Session; last: boolean }) {
  const ui = useSidebar();
  const location = useLocation();
  const href = vibeHref(vibe.id, chat.id);
  const label = sessionLabel(chat);
  const editing = ui.rename?.kind === "session" && ui.rename.id === chat.id && ui.rename.site === "tree";
  return (
    <div className="wt-row-wrap sb-row">
      <div
        className={`tree-row tree-row--worktree-session sb-agent${isUnread(chat) ? " sb-agent--unread" : ""}`}
        data-active={ui.pathname === href}
        style={{ position: "relative" }}
        title={`${label} · chat with ${vibe.name}`}
        onClickCapture={suppressDoubleClickNavigation}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          ui.startRename("session", chat.id, label, "tree");
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openMenu({ kind: "session", session: chat, rect: pointRect(e.clientX, e.clientY) });
        }}
      >
        <Link
          to={href}
          className="wt-row__stretch-link"
          aria-label={`Open chat ${label}`}
          draggable={false}
          data-nav-row
          data-ren={`session:${chat.id}`}
          onClick={(e) => {
            ui.closeDrawer();
            if (isModifiedClick(e)) return;
            requestPaneFlash(chat.id);
            if (ui.isMobile) {
              useMapViewStore.getState().setView(baseKey({ kind: "vibe", id: vibe.id, dir: "" }), "tabs");
              return;
            }
            selectFromOutside(chat, parseBasePath(location.pathname, location.search));
          }}
        />
        <span className="sb-guides" aria-hidden>
          <span className={`sb-guide sb-guide--elbow${last ? " sb-guide--last" : ""}`} />
        </span>
        <AgentIcon session={chat} />
        {editing ? (
          <RenameInput className="direct-session__label direct-session__rename-input" />
        ) : (
          <span className="direct-session__label">{label}</span>
        )}
        <div className="wt-row__trail" style={{ position: "relative", zIndex: 2 }}>
          <RelativeTime className="wt-row__time" at={sessionActivityAt(chat)} />
          <SessionMenuButton session={chat} />
        </div>
      </div>
    </div>
  );
}

export function VibesList({ vibes }: { vibes: Vibe[] }) {
  const ui = useSidebar();
  const navigate = useNavigate();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const activeVibe = vibes.find((v) => ui.pathname.startsWith(`${vibeHref(v.id)}/`));
    if (activeVibe) setOpen((o) => (o[activeVibe.id] ? o : { ...o, [activeVibe.id]: true }));
  }, [ui.pathname, vibes]);
  return (
    <section className="sb-vibes__list" aria-label="Vibes">
      {vibes.map((vibe) => {
        const { chats, needsYou } = vibeRollup(vibe.id, ui.sessions, ui.sessionStates);
        const hit = !ui.query || ui.match(vibe.name);
        const shown = hit ? chats : chats.filter((c) => ui.match(sessionLabel(c)));
        if (!hit && shown.length === 0) return null;
        const onIt = ui.pathname === vibeHref(vibe.id) || ui.pathname.startsWith(`${vibeHref(vibe.id)}/`);
        const expanded = ui.query ? true : (open[vibe.id] ?? onIt);
        return (
          <div key={vibe.id}>
            <div className="tree-row sb-space" data-active={ui.pathname === vibeHref(vibe.id)} style={{ position: "relative" }} title={`${vibe.name}: its memory, folder and chats`}>
              <Link
                to={vibeHref(vibe.id)}
                className="wt-row__stretch-link"
                aria-label={`Open Vibe ${vibe.name}`}
                draggable={false}
                data-nav-row
                onClick={(e) => {
                  if (isModifiedClick(e)) return;
                  frame(parseBasePath(ui.pathname, window.location.search), { kind: "vibe", id: vibe.id, dir: "" });
                  if (ui.pathname === vibeHref(vibe.id)) {
                    e.preventDefault();
                    setOpen((o) => ({ ...o, [vibe.id]: !expanded }));
                    return;
                  }
                  setOpen((o) => ({ ...o, [vibe.id]: true }));
                  ui.closeDrawer();
                }}
              />
              <button
                type="button"
                className="sb-space__toggle"
                aria-label={`${expanded ? "Hide" : "Show"} ${vibe.name}'s chats`}
                aria-expanded={expanded}
                onClick={() => setOpen((o) => ({ ...o, [vibe.id]: !expanded }))}
              >
                <StatusBadge status={needsYou ? "waiting_for_human" : "none"} size={20} surface="sidebar">
                  <VibeAvatar vibe={vibe} size={20} disc />
                </StatusBadge>
              </button>
              <span className="tree-row__label">{vibe.name}</span>
              <span className="sb-count">{chats.length}</span>
              <button
                type="button"
                className="icon-btn tree-row__action sb-above"
                aria-label={`New chat with ${vibe.name}`}
                title="New chat"
                onClick={() => {
                  ui.closeDrawer();
                  // The new chat's composer is in Tabs; the map has nowhere to show it.
                  useMapViewStore.getState().setView(baseKey({ kind: "vibe", id: vibe.id, dir: "" }), "tabs");
                  navigate(pathForBase({ kind: "vibe", id: vibe.id, dir: "" }), { state: { newVibeChat: Date.now() } });
                }}
              >
                <Plus size={16} />
              </button>
            </div>
            <Collapse open={expanded} instant={!!ui.query}>
              {chats.length === 0 ? <div className="sb-note">No chats yet.</div> : shown.map((c, i) => <ChatRow key={c.id} vibe={vibe} chat={c} last={i === shown.length - 1} />)}
            </Collapse>
          </div>
        );
      })}
      {vibes.length === 0 ? <div className="sb-note">No Vibes yet.</div> : null}
    </section>
  );
}
