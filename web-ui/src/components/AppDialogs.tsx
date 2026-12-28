import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useServerStore } from "@/hooks/useServerStore";
import { closeAppDialog } from "@/lib/appDialogs";
import { parseBasePath, registerNavigator } from "@/lib/baseRoutes";
import { registerCommand } from "@/lib/commands";
import { openNewAgentDraft } from "@/lib/projectDraft";
import { RenameAgentDialog } from "@/components/agent/RenameAgentDialog";
import { AddAgentsDialog } from "@/components/spaces/AddAgentsDialog";
import { SaveSpaceDialog } from "@/components/spaces/SaveSpaceDialog";
import { SpaceNameDialog } from "@/components/spaces/SpaceNameDialog";
import { SpaceTerminalDialog } from "@/components/spaces/SpaceTerminalDialog";
import { NewVibeDialog } from "@/components/vibes/NewVibeDialog";

/** Desktop: the new-worktree shortcut opens a new-worktree draft. Phones keep the draft page (the fallback). */
function useNewWorktreeShortcut(api: ApiInstance) {
  const isMobile = useIsMobile();
  const { pathname, search } = useLocation();
  useEffect(() => {
    if (isMobile) return undefined;
    const base = parseBasePath(pathname, search);
    if (base?.kind !== "project" && base?.kind !== "worktree") return undefined;
    return registerCommand("newWorktree", {
      run: () => {
        const projectId =
          base.kind === "project" ? base.id : useServerStore.getState().worktrees.find((w) => w.id === base.id)?.projectId;
        if (!projectId) return;
        void openNewAgentDraft(api, {
          base: { kind: "project", id: projectId, dir: "" },
          useWorktree: true,
        });
      },
    });
  }, [api, isMobile, pathname, search]);
}

/** The app-level dialogs (Space, Vibe, agent rename); this host (mounted once in `Workspace`) shows the requested one. */
export function AppDialogs({ api }: { api: ApiInstance }) {
  const navigate = useNavigate();
  useEffect(() => registerNavigator(navigate), [navigate]);
  const dialog = useWorkspaceStore((s) => s.appDialog);
  useNewWorktreeShortcut(api);
  if (!dialog) return null;
  const common = { api, onClose: closeAppDialog };
  switch (dialog.kind) {
    case "save-space":
      return <SaveSpaceDialog {...common} base={dialog.base} />;
    case "space-name":
      return <SpaceNameDialog {...common} spaceId={dialog.spaceId} members={dialog.members} />;
    case "add-agents":
      return <AddAgentsDialog {...common} spaceId={dialog.spaceId} />;
    case "space-terminal":
      return <SpaceTerminalDialog {...common} spaceId={dialog.spaceId} placeInGroup={dialog.placeInGroup} />;
    case "new-vibe":
      return <NewVibeDialog {...common} />;
    case "rename-session":
      return <RenameAgentDialog {...common} sessionId={dialog.sessionId} />;
  }
}
