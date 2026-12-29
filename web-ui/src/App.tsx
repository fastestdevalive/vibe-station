import { contextKey } from "@/hooks/useStore";
import { useDemoEnv } from "./context/DemoEnv";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useEffect } from "react";
import { Workspace } from "./routes/Workspace";
import { LoginScreen } from "./components/auth/LoginScreen";
import { DaemonUnreachable } from "./components/auth/DaemonUnreachable";
import { TopBar } from "./components/layout/TopBar";
import { useAuth } from "./hooks/useAuth";
import { startThemeSync } from "./hooks/useTheme";
import { DevStatePanel } from "./components/dev/DevStatePanel";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { api } from "./api";
import { useOpenFilesChanged, usePendingFileOpens } from "./hooks/usePendingFileOpens";
import { useWorkspaceStore } from "./hooks/useStore";
import { useBrowserOpens } from "./hooks/useBrowserOpens";
import { useThisMachine } from "./lib/thisMachine";
import { useIsMobile } from "./hooks/useIsMobile";
import { useToolsBaseStore } from "./lib/toolsPaneView";
import { useBaseView } from "./store/baseLayoutStore";
import { useOobeGate } from "./hooks/useOobeGate";
import { OobeFlow } from "./components/oobe/OobeFlow";
import { setLinkNavigator } from "./lib/links/linkNavigator";
import { installCommentCover } from "@/components/comments/data/commentJump";
import { installFrameFocusGuard } from "./lib/frameFocus";
import { LinkNoticeHost } from "./components/links/LinkNoticeHost";
import { ToastHost } from "./components/ui/ToastHost";

/**
 * Pure decision for the `navigate` WS handler — extracted so the cold-start
 * branch is unit-testable without rendering the whole app.
 *
 * Returns what the window should do on a Navigate event:
 *  - `"navigate"`: same-window navigate to the project. Plain browser tabs
 *    (no Tauri) always do this; inside the Tauri shell it's the MAIN window
 *    receiving a `newWindow:false` event — which is the cold-start case (the
 *    main window's first WS connection lands inside the daemon's 3s replay
 *    window where newWindow is hardcoded false).
 *  - `"spawn"`: the main window got a fresh `newWindow:true` event → open a
 *    new OS window (loop-prevention guard 1).
 *  - `"none"`: a NON-"main" (secondary project-*) window — must neither
 *    navigate itself nor spawn (loop-prevention guard 2).
 */
export type NavigateAction = "spawn" | "navigate" | "none";

export function buildNavigatePath(target: {
  projectId?: string;
  worktreeId?: string;
  dir?: string;
  spaceId?: string;
}): string | null {
  if (target.spaceId) {
    return `/spaces/${encodeURIComponent(target.spaceId)}`;
  }
  const dirSuffix = target.dir ? `?dir=${encodeURIComponent(target.dir)}` : "";
  if (target.worktreeId) {
    return `/worktree/${target.worktreeId}${dirSuffix}`;
  }
  if (target.projectId) {
    return `/project/${target.projectId}${dirSuffix}`;
  }
  return null;
}

export function resolveNavigateAction(opts: {
  projectId?: string;
  newWindow: boolean;
  isTauri: boolean;
  label: string | undefined;
  /** The user's "`vst <path>` opens in" setting. */
  openTarget?: "new" | "this";
}): NavigateAction {
  if (!opts.isTauri) return "navigate";
  if (opts.label === "main") return opts.newWindow && opts.openTarget !== "this" ? "spawn" : "navigate";
  if (opts.projectId && opts.label === `project-${opts.projectId}` && opts.newWindow) {
    return "navigate";
  }
  return "none";
}

/**
 * `vst file open` / `vst browser open` must work whichever tool tab is showing. On desktop a file opens as a
 * tab in the splits, so the queue is drained only once the context's splits are on screen; until then (cold load,
 * Settings) it stays queued on the daemon. Its own component: a layout change must not re-render the shell.
 */
function PendingFileOpens() {
  // Not a Vibe: the daemon queues opens for worktrees and projects only.
  const contextId = useWorkspaceStore((s) => (s.activeVibeContextId ? null : contextKey(s)));
  const isMobile = useIsMobile();
  const base = useToolsBaseStore((s) => s.base);
  const view = useBaseView(base);
  const ready = isMobile || (!!base && !!view && (base.kind === "space" || base.id === contextId));
  usePendingFileOpens(api, ready ? contextId : null);
  useThisMachine(api);
  useBrowserOpens(api, ready ? contextId : null, ready && !isMobile && base?.kind === "space" ? base.id : null);
  return null;
}

function AppShell() {
  const env = useDemoEnv();
  const { status, authed, loading, onLoginSuccess } = useAuth();
  const oobe = useOobeGate(api, { enabled: authed });
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    setLinkNavigator(navigate);
    return () => setLinkNavigator(null);
  }, [navigate]);

  useEffect(() => installFrameFocusGuard(), []);
  useEffect(() => installCommentCover(), []);

  // The saved theme applies on every page, not only once a `useTheme` consumer mounts. After sign-in only: a
  // pre-login `GET /settings` fails and the boot does not retry. Not the hook, so a theme change re-renders no shell.
  useEffect(() => {
    if (authed) startThemeSync();
  }, [authed]);

  // Always-mounted durable open-files sync (Phase 7, Fix E): the
  // `openFiles:changed` WS subscription must run unconditionally (not only
  // while the Files tool panel is mounted), or a CLI-driven open/close made
  // while a different tool panel is open would never reach the store.
  useOpenFilesChanged(api);
  // Start the WS connection immediately on app mount, before auth resolves.
  // Without this, the WS only starts inside Workspace (which only renders when
  // authed=true), creating a deadlock: auth retry needs ws:open, ws:open needs
  // Workspace, Workspace needs authed. Calling it here breaks the cycle.
  useEffect(() => {
    api.startConnection();
  }, []);

  // `?openProject=<id>[&worktreeId=<wid>][&dir=<dir>]` or `?openSpace=<id>` entry
  // point: a newly-spawned window loads with these query params and routes on
  // mount without coupling window creation to the router's history API directly.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const openSpace = params.get("openSpace") ?? undefined;
    const openProject = params.get("openProject") ?? undefined;
    const worktreeId = params.get("worktreeId") ?? undefined;
    const dir = params.get("dir") ?? undefined;
    const path = buildNavigatePath({
      projectId: openProject,
      worktreeId,
      dir,
      spaceId: openSpace,
    });
    if (path) {
      navigate(path, { replace: true });
    }
  }, []);

  // "Open in new window" for a project whose window already exists: the desktop shell focuses that window and
  // hands the target to it alone (`focus_or_spawn_window` in desktop/src-tauri/src/main.rs).
  useEffect(() => {
    const onOpenTarget = (e: Event) => {
      const path = buildNavigatePath((e as CustomEvent<Parameters<typeof buildNavigatePath>[0]>).detail);
      if (path && path !== window.location.pathname + window.location.search) navigate(path);
    };
    window.addEventListener("vst:open-target", onOpenTarget);
    return () => window.removeEventListener("vst:open-target", onOpenTarget);
  }, [navigate]);

  // Handle `navigate` WS events emitted by POST /open (vst open <path>).
  // Phase 1 (item 1.13): a plain browser tab (no __TAURI_INTERNALS__) lands on
  // the target project's own view instead of the dashboard home. Phase 5
  // (item 5.6) extends this for the Tauri shell per Decision 4: only the
  // "main" window acts on ev.newWindow (loop-prevention guard 1) by spawning a
  // new OS window; a secondary project-* window — including its own first WS
  // connection, which lands inside the daemon's 3s replay window where
  // newWindow is always false (item 1.7) — ignores the event entirely.
  //
  // Cold-start fix: the MAIN window's own very first WS connection also lands
  // inside that replay window (which hardcodes newWindow:false), so on a fresh
  // `vst <path>` launch nothing ever navigated this window and the user landed
  // on the dashboard instead of the project. When label==="main" and newWindow
  // is false we same-window navigate to the project. The only other time
  // newWindow:false reaches an already-alive main window is a rare within-3s
  // reconnect coincidence, and navigating it to the project it was just asked
  // to open is still reasonable — not a regression. Only a NON-"main" window
  // (secondary project-*) must do nothing, which is what stops its own
  // reconnect from spawning yet another window (loop-prevention guard 2).
  useEffect(() => {
    return api.on("navigate", (ev) => {
      if (ev.type !== "navigate") return;
      const path = buildNavigatePath(ev);
      if (!path) return;
      const tauri = (
        window as unknown as {
          __TAURI_INTERNALS__?: {
            invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__;
      if (!tauri) {
        navigate(path); // plain browser tab
        return;
      }
      const label = (window as unknown as Record<string, unknown>).__VST_WINDOW_LABEL__;
      const action = resolveNavigateAction({
        projectId: ev.projectId,
        newWindow: ev.newWindow,
        isTauri: !!tauri,
        label: label as string | undefined,
        openTarget: useWorkspaceStore.getState().cliOpenTarget,
      });
      if (action === "navigate") {
        navigate(path);
      } else if (action === "spawn") {
        if (ev.spaceId) {
          tauri.invoke("open_space_window", { spaceId: ev.spaceId }).catch(() => {
            navigate(path);
          });
        } else if (ev.projectId) {
          tauri
            .invoke("open_project_window", {
              projectId: ev.projectId,
              worktreeId: ev.worktreeId ?? null,
              dir: ev.dir ?? null,
            })
            .catch(() => {
              navigate(path); // spawn failed — fall back to same-window
            });
        } else {
          navigate(path);
        }
      }
      // "none" (non-"main" Tauri window): do nothing — it must not navigate
      // itself or spawn. This is loop-prevention guard 2: a secondary
      // project-*/space-* window's own first connection (inside the replay
      // window) ignores the event, so it never spawns yet another window.
    });
  }, [navigate]);

  if (loading) {
    // Minimal loading state — TopBar with login mode, blank content area
    return (
      <div style={{ display: "flex", flexDirection: "column", height: env.demo ? "100%" : "100dvh" }}>
        <TopBar
          layoutMode="login"
          projects={[]}
          isMobile={false}
          onToggleLeftSidebar={() => {}}
          leftSidebarCollapsed={false}
          mobileSidebarOpen={false}
          onOpenQuickOpen={() => {}}
        />
      </div>
    );
  }

  if (status === "unreachable") {
    // Daemon/proxy can't be asked — NOT a logout. useAuth keeps retrying.
    return (
      <div style={{ display: "flex", flexDirection: "column", height: env.demo ? "100%" : "100dvh" }}>
        <TopBar
          layoutMode="login"
          loginStatus="● reconnecting…"
          projects={[]}
          isMobile={false}
          onToggleLeftSidebar={() => {}}
          leftSidebarCollapsed={false}
          mobileSidebarOpen={false}
          onOpenQuickOpen={() => {}}
        />
        <DaemonUnreachable />
      </div>
    );
  }

  if (!authed) {
    return (
      <div style={{ display: "flex", flexDirection: "column", height: env.demo ? "100%" : "100dvh" }}>
        <TopBar
          layoutMode="login"
          projects={[]}
          isMobile={false}
          onToggleLeftSidebar={() => {}}
          leftSidebarCollapsed={false}
          mobileSidebarOpen={false}
          onOpenQuickOpen={() => {}}
        />
        <LoginScreen onSuccess={onLoginSuccess} />
      </div>
    );
  }

  if (oobe.loading) {
    // Minimal loading shell while useOobeGate's own getOobeState() effect is in
    // flight — never calls getOobeState() a second time, just renders.
    return (
      <div style={{ display: "flex", flexDirection: "column", height: env.demo ? "100%" : "100dvh" }}>
        <TopBar
          layoutMode="login"
          projects={[]}
          isMobile={false}
          onToggleLeftSidebar={() => {}}
          leftSidebarCollapsed={false}
          mobileSidebarOpen={false}
          onOpenQuickOpen={() => {}}
        />
      </div>
    );
  }

  if (!oobe.completed) {
    return (
      <OobeFlow
        api={api}
        currentStep={oobe.currentStep}
        defaultProjectsDir={oobe.defaultProjectsDir}
        vstHome={oobe.vstHome}
        onStep1Confirmed={oobe.markStep1Confirmed}
        onStep2Confirmed={oobe.markStep2Confirmed}
        onCompleted={oobe.markCompleted}
      />
    );
  }

  return (
    <>
      {/* Boundary wraps just the routed content, not DevStatePanel — so the
          dev state-simulator popup stays usable for debugging even if the
          workspace tree itself crashes (see ErrorBoundary.tsx). */}
      <ErrorBoundary label="Workspace">
        <Routes>
          <Route path="/" element={<Workspace />} />
          <Route path="/project/:projectId" element={<Workspace />} />
          <Route path="/project/:projectId/:sessionId" element={<Workspace />} />
          <Route path="/settings" element={<Workspace />} />
          <Route path="/settings/:sectionId" element={<Workspace />} />
          <Route path="/worktree" element={<Workspace />} />
          <Route path="/worktree/:wtId" element={<Workspace />} />
          <Route path="/worktree/:wtId/:sessionId" element={<Workspace />} />
          <Route path="/session/:directSessionId" element={<Workspace />} />
          <Route path="/spaces/:spaceId" element={<Workspace />} />
          <Route path="/spaces/:spaceId/:sessionId" element={<Workspace />} />
          <Route path="/vibes" element={<Workspace />} />
          <Route path="/vibes/:vibeId" element={<Workspace />} />
          <Route path="/vibes/:vibeId/:sessionId" element={<Workspace />} />
          <Route path="/draft/new" element={<Workspace />} />
          <Route path="/draft/subagent/:parentSessionId" element={<Workspace />} />
          <Route path="/draft/:draftSessionId" element={<Workspace />} />
          {/* Detached-workspace view (agent-interaction-workspaces/04-workspaces
              Phase 3a, Decision 4) — a saved WorkspaceDoc's own route,
              independent of any worktree. "/workspace" (singular, no param,
              just above) is a pre-existing stale redirect and unrelated. */}
          <Route path="/workspaces/:workspaceId" element={<Workspace />} />
          <Route path="/workspace" element={<Navigate to="/worktree" replace />} />
          <Route path="/dashboard" element={<Navigate to="/" replace />} />
        </Routes>
      </ErrorBoundary>
      <DevStatePanel />
      <PendingFileOpens />
      <LinkNoticeHost />
      <ToastHost />
    </>
  );
}

export function App() {
  return <AppShell />;
}
