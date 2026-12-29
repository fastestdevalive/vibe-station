import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Vibe } from "@/api/types";
import { LocalDraftComposer } from "@/components/draft/LocalDraftComposer";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { useNewVibeChatRequest } from "@/hooks/useNewVibeChatRequest";
import { pathForBase } from "@/lib/baseRoutes";
import { useVibesStore } from "@/store/vibesStore";
import { useIsMobile } from "@/hooks/useIsMobile";
import { ExternalEditBanner } from "./ExternalEditBanner";
import { useVibeFiles } from "./useVibeFiles";
import { VibeChatList } from "./VibeChatList";
import { VibeChatView } from "./VibeChatView";
import { VibeFilesOverlay } from "./VibeFilesOverlay";
import { VibeHeader } from "./VibeHeader";
import { needsYou } from "@/lib/worktreeStatus";
import { chatStatus, vibeChats } from "./vibeModel";
import { VibeSideColumn } from "./VibeSideColumn";
import { VibeStartBox } from "./VibeStartBox";
import "@/styles/vibes.css";

export function VibeHome({
  api,
  vibe,
  onNewChat,
}: {
  api: ApiInstance;
  vibe: Vibe;
  onNewChat?: () => void;
}) {
  const navigate = useNavigate();
  const sessions = useServerStore((s) => s.sessions);
  const states = useWorkspaceStore((s) => s.sessionStates);
  const chats = vibeChats(vibe.id, sessions, states);
  const files = useVibeFiles(api, vibe);
  const [composing, setComposing] = useState(false);
  const startComposing = useCallback(() => setComposing(true), []);
  useNewVibeChatRequest(!onNewChat, startComposing);
  const isMobile = useIsMobile();
  // In the URL so the phone's Back closes the files.
  const [params, setParams] = useSearchParams();
  const browsing = isMobile && params.get("browse") === "files";
  const location = useLocation();
  // Reached inside the app: leaving is a Back (to the Vibe page or the chat). A directly loaded URL has no
  // entry to go back to.
  // Once per opening: a second tap or Escape before the Back lands would leave the Vibe too.
  const closing = useRef(false);
  useEffect(() => {
    if (!browsing) closing.current = false;
  }, [browsing]);
  const closeBrowse = () => {
    if (closing.current) return;
    closing.current = true;
    if (location.key !== "default") navigate(-1);
    else setParams({}, { replace: true });
  };

  if (composing) {
    return (
      <LocalDraftComposer
        api={api}
        target={{ kind: "vibe", vibeId: vibe.id }}
        onStarted={({ sessionId }) => {
          setComposing(false);
          navigate(pathForBase({ kind: "vibe", id: vibe.id, dir: "" }, sessionId));
        }}
        onDiscard={() => setComposing(false)}
      />
    );
  }

  return (
    <div className="vibe-page">
      <VibeHeader
        api={api}
        vibe={vibe}
        chatCount={chats.length}
        waiting={chats.filter((c) => needsYou(chatStatus(c, states))).length}
      />
      {files.external
        .filter((e) => e.file !== "MEMORY.md")
        .map((e) => (
          <ExternalEditBanner key={e.file} api={api} vibeId={vibe.id} {...e} onDone={files.reload} />
        ))}
      <div className="vibe-cols">
        <section className="vibe-main" aria-label="Chats">
          <VibeStartBox
            api={api}
            vibe={vibe}
            chatCount={chats.length}
            onNewChat={onNewChat ?? (() => setComposing(true))}
          />
          <VibeChatList api={api} chats={chats} />
        </section>
        <VibeSideColumn
          api={api}
          vibe={vibe}
          files={files}
          {...(isMobile ? { onBrowse: () => setParams({ browse: "files" }) } : {})}
        />
      </div>
      {browsing ? <VibeFilesOverlay api={api} vibe={vibe} onClose={closeBrowse} /> : null}
    </div>
  );
}

/** `/vibes/:id` and `/vibes/:id/:sessionId`. */
export function VibePage({ api, vibeId, sessionId }: { api: ApiInstance; vibeId: string; sessionId?: string }) {
  const vibe = useVibesStore((s) => s.vibes.find((v) => v.id === vibeId));
  // A missing Vibe is left to `useBaseGuard`.
  if (!vibe) return null;
  if (sessionId) return <VibeChatView api={api} vibe={vibe} sessionId={sessionId} />;
  return <VibeHome key={vibe.id} api={api} vibe={vibe} />;
}
