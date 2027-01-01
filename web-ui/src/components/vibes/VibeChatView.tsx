import { ChevronLeft } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Vibe } from "@/api/types";
import { AgentPaneSlot } from "@/components/layout/AgentPaneSlot";
import { useServerStore } from "@/hooks/useServerStore";
import { baseKey } from "@/lib/baseLayout";
import { pathForBase } from "@/lib/baseRoutes";
import { cliDisplayName } from "@/lib/cliNames";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { useMapViewStore } from "@/store/mapViewStore";
import { VibeAvatar } from "./VibeAvatar";
import { tildePath } from "./vibeModel";

/** One chat: the ordinary agent pane, with a way back to its Vibe in its bar. */
export function VibeChatView({ api, vibe, sessionId }: { api: ApiInstance; vibe: Vibe; sessionId: string }) {
  const navigate = useNavigate();
  const sessions = useServerStore((s) => s.sessions);
  const mapOpen = useMapViewStore((s) => s.viewByPlace[baseKey({ kind: "vibe", id: vibe.id, dir: "" })] === "map");
  const id = resolveSupersededChain(sessionId, sessions) ?? sessionId;
  const chat = sessions.find((s) => s.id === id && s.vibeId === vibe.id);
  const back = () => navigate(pathForBase({ kind: "vibe", id: vibe.id, dir: "" }));
  if (!chat) {
    return (
      <div className="vibe-chatview vibe-chatview--missing">
        <p className="vibe-note">This chat isn&apos;t here any more.</p>
        <button type="button" className="btn vibe-chatview__back" onClick={back}>
          <ChevronLeft size={14} aria-hidden="true" />
          Back to {vibe.name}
        </button>
      </div>
    );
  }
  // The pane's one bar is the agent bar: the way back to the Vibe is its first crumb.
  const where = `${tildePath(vibe.folder)} · ${cliDisplayName(chat.cli ?? vibe.defaultCli)}`;
  return (
    <div className="vibe-chatview">
      <AgentPaneSlot
        api={api}
        sessionId={chat.id}
        session={chat}
        obscured={mapOpen}
        crumb={
          <>
            <button
              type="button"
              className="agent-bar__vibe"
              title={`Back to ${vibe.name}: memory, folder and all chats\n${where}`}
              aria-label={`Back to ${vibe.name}`}
              onClick={back}
            >
              <ChevronLeft size={14} className="agent-bar__chev" aria-hidden="true" />
              <VibeAvatar vibe={vibe} size={14} />
              <span className="agent-bar__vibe-name">{vibe.name}</span>
            </button>
            <span className="agent-bar__slash" aria-hidden="true">/</span>
          </>
        }
      />
    </div>
  );
}
