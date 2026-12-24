import { useState } from "react";
import { ChevronDown, ChevronRight, Link2, Pin } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { DoneTag, StatusBadge } from "@/components/layout/StatusBadge";
import { AddToSpaceMenu } from "@/components/spaces/AddToSpaceMenu";
import { liveSubagents, useAgentActions } from "@/hooks/useAgentActions";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { pathForBase } from "@/lib/baseRoutes";
import { sessionLabel } from "@/lib/sessionLabel";
import { useSessionStatus } from "@/lib/statusBadge";
import { formatTimeAgo } from "@/lib/timeAgo";
import { VibeMenu } from "./VibeMenu";
import { needsYou } from "@/lib/worktreeStatus";
import { chatStatus } from "./vibeModel";

/** Project agents (not Vibe chats) that report to `chat`. */
export function reportingAgents(chat: Session, sessions: Session[]): Session[] {
  return liveSubagents(chat, sessions).filter((s) => !s.vibeId && s.type === "agent");
}

function ChatMenuItems({ api, chat, close, open }: { api: ApiInstance; chat: Session; close: () => void; open: (s: Session) => void }) {
  const [space, setSpace] = useState(false);
  const { actions } = useAgentActions(api, chat, open);
  if (space) return <AddToSpaceMenu api={api} member={{ kind: "session", sessionId: chat.id }} onClose={close} />;
  return (
    <>
      {actions
        .filter((a) => a.key === "pin" || a.key === "done" || a.key === "add-to-space")
        .map((a) => (
          <button
            key={a.key}
            type="button"
            role="menuitem"
            onClick={() => {
              if (a.submenu === "space") return setSpace(true);
              a.run?.();
              close();
            }}
          >
            {a.label}
          </button>
        ))}
    </>
  );
}

function ChatRow({ api, chat, open }: { api: ApiInstance; chat: Session; open: (s: Session) => void }) {
  const { status, pr } = useSessionStatus(chat);
  const reporting = useServerStore((s) => reportingAgents(chat, s.sessions).length);
  const name = sessionLabel(chat);
  return (
    <div className={`vibe-chat${status === "done" ? " vibe-chat--done" : ""}`}>
      <button type="button" className="vibe-chat__open" title={`Open ${name}`} onClick={() => open(chat)}>
        <StatusBadge status={status} pr={pr} size={14} surface="card">
          <SessionHarnessIcon session={chat} size={14} />
        </StatusBadge>
        <span className="vibe-chat__name">{name}</span>
        {status === "done" ? <DoneTag /> : null}
        <span className="vibe-chat__preview">{status === "working" ? "Working…" : ""}</span>
        {reporting > 0 ? (
          <span className="vibe-chat__aux" title={`${reporting} project ${reporting === 1 ? "agent reports" : "agents report"} here`}>
            <Link2 size={12} aria-hidden="true" />
            {reporting}
          </span>
        ) : null}
        {chat.pinnedAt ? <Pin size={11} className="vibe-chat__aux" aria-label="Pinned" /> : null}
        <span className="vibe-chat__aux">{formatTimeAgo(chat.lastActivityAt ?? chat.createdAt)}</span>
      </button>
      <VibeMenu label={`More for ${name}`}>
        {(close) => <ChatMenuItems api={api} chat={chat} close={close} open={open} />}
      </VibeMenu>
    </div>
  );
}

/** Needs you, then the other chats by last activity, then Done folded. */
export function VibeChatList({ api, chats }: { api: ApiInstance; chats: Session[] }) {
  const navigate = useNavigate();
  const states = useWorkspaceStore((s) => s.sessionStates);
  const [showDone, setShowDone] = useState(false);
  const open = (s: Session) => {
    if (s.vibeId) navigate(pathForBase({ kind: "vibe", id: s.vibeId, dir: "" }, s.id));
  };
  const done = chats.filter((c) => chatStatus(c, states) === "done");
  const waiting = chats.filter((c) => needsYou(chatStatus(c, states)));
  const rest = chats.filter((c) => !done.includes(c) && !waiting.includes(c));
  const row = (chat: Session) => <ChatRow key={chat.id} api={api} chat={chat} open={open} />;

  return (
    <>
      {waiting.length ? (
        <section className="vibe-list" aria-label="Needs you">
          <h4 className="vibe-heading">Needs you</h4>
          {waiting.map(row)}
        </section>
      ) : null}
      {rest.length || !waiting.length ? (
        <section className="vibe-list" aria-label={waiting.length ? "Other chats" : "Chats"}>
          {waiting.length ? <h4 className="vibe-heading">Other chats</h4> : null}
          {rest.map(row)}
          {!chats.length ? <p className="vibe-note">No chats yet. Start one above.</p> : null}
        </section>
      ) : null}
      {done.length ? (
        <div className="vibe-list">
          <button type="button" className="vibe-fold" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
            {showDone ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            Done · {done.length}
          </button>
          {showDone ? done.map(row) : null}
        </div>
      ) : null}
    </>
  );
}
