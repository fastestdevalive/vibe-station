import { Pin, Plus } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { openAppDialog } from "@/lib/appDialogs";
import { pathForBase } from "@/lib/baseRoutes";
import { cliDisplayName } from "@/lib/cliNames";
import { sessionLabel } from "@/lib/sessionLabel";
import { useSessionStatus } from "@/lib/statusBadge";
import { formatTimeAgo } from "@/lib/timeAgo";
import { useVibesStore } from "@/store/vibesStore";
import { VibeAvatar } from "./VibeAvatar";
import { tildePath, vibeChats, vibeStatus } from "./vibeModel";
import "@/styles/vibes.css";

/** The card's last line, read like a dashboard row: icon with status, name, time. */
function LatestChat({ chat }: { chat: Session }) {
  const { status, pr } = useSessionStatus(chat);
  return (
    <span className="vibe-card__latest">
      <StatusBadge status={status} pr={pr} size={14} surface="card">
        <SessionHarnessIcon session={chat} size={14} />
      </StatusBadge>
      <span className="vibe-card__chat">{sessionLabel(chat)}</span>
      <span className="vibe-card__time">{formatTimeAgo(chat.lastActivityAt ?? chat.createdAt)}</span>
    </span>
  );
}

/** `/vibes`: one card per Vibe, pinned first. */
export function VibesPage(_props: { api?: ApiInstance }) {
  const navigate = useNavigate();
  const vibes = useVibesStore((s) => s.vibes);
  const sessions = useServerStore((s) => s.sessions);
  const states = useWorkspaceStore((s) => s.sessionStates);
  const ordered = [...vibes].sort((a, b) => Number(!!b.pinnedAt) - Number(!!a.pinnedAt));

  return (
    <div className="vibes-page">
      <div className="vibes-page__head">
        <div className="vibes-page__title">
          <h2>Vibes</h2>
          <div className="vibe-meta">
            {vibes.length} {vibes.length === 1 ? "Vibe" : "Vibes"} · persistent agents with their own memory and folder, not
            tied to a project
          </div>
        </div>
        <button type="button" className="btn btn--primary" onClick={() => openAppDialog({ kind: "new-vibe" })}>
          <Plus size={13} aria-hidden="true" /> New Vibe
        </button>
      </div>
      <div className="vibes-grid">
        {ordered.map((vibe) => {
          const chats = vibeChats(vibe.id, sessions, states);
          const latest = chats[0];
          return (
            <button
              key={vibe.id}
              type="button"
              className="vibe-card"
              onClick={() => navigate(pathForBase({ kind: "vibe", id: vibe.id, dir: "" }))}
            >
              <span className="vibe-card__top">
                <StatusBadge status={vibeStatus(chats, states)} size={34} surface="card">
                  <VibeAvatar vibe={vibe} size={34} />
                </StatusBadge>
                <span className="vibe-card__body">
                  <span className="vibe-card__name">
                    <span>{vibe.name}</span>
                    {vibe.pinnedAt ? <Pin size={11} aria-label="Pinned" /> : null}
                  </span>
                  <span className="vibe-card__folder">{tildePath(vibe.folder)}</span>
                </span>
              </span>
              <span className="vibe-card__facts">
                {cliDisplayName(vibe.defaultCli)} · {chats.length} {chats.length === 1 ? "chat" : "chats"} ·{" "}
                {vibe.memoryCount} saved {vibe.memoryCount === 1 ? "item" : "items"}
              </span>
              {latest ? <LatestChat chat={latest} /> : <span className="vibe-card__latest vibe-card__latest--none">No chats yet</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
