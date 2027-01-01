import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ApiInstance } from "@/api";
import type { PrStatus, Session } from "@/api/types";
import { apiErrorText } from "@/lib/apiErrorText";
import { sessionLabel } from "@/lib/sessionLabel";
import { ScheduleButton } from "@/components/schedule/ScheduleButton";
import { ScheduleStrip } from "@/components/schedule/ScheduleStrip";
import { RescheduleHost, type EditingScheduled } from "@/components/schedule/RescheduleHost";
import { useScheduledSends } from "@/components/schedule/useScheduledSends";
import { ChatOptionsButton } from "@/components/chat-options/ChatOptionsMenu";
import { TerminalPane } from "./TerminalPane";
import { SessionAccountSwitch } from "@/components/accounts/SessionAccountSwitch";
import { sessionCli } from "@/lib/accounts";
import { AccountBanner } from "@/components/accounts/AccountBanner";
import { useModesStore } from "@/store/modesStore";
import { TerminalAttachmentUpload } from "./TerminalAttachmentUpload";
import { ChatPane } from "./ChatPane";
import { PaneDialogHost } from "./PaneDialogHost";
import { AgentBar } from "@/components/agent/AgentBar";
import { useMarkViewed } from "@/hooks/useMarkViewed";
import { sessionStatus, isNeedsApproval } from "@/lib/worktreeStatus";
import { TerminalPermissionStrip } from "@/components/permissions/TerminalPermissionStrip";
import { useSessionPermissions } from "@/components/permissions/useSessionPermissions";
import { resolveStatusClass } from "@/lib/statusColor";
import { useWorkspaceStore } from "@/hooks/useStore";
import { usePaneDialogs } from "@/hooks/usePaneDialogs";

interface AgentPaneSlotProps {
  api: ApiInstance;
  /** Active agent session for this slot (worktree main/additional or direct). */
  sessionId: string | null;
  session?: Session;
  /**
   * The session's worktree's CURRENT branch (D20), or `null`/`undefined` for
   * a direct (worktree-less) session. Required to branch-guard `pr` the same
   * way `WorkspaceCanvas.tsx`/`LeftSidebar.tsx` do — without it, a stale PR
   * from a branch the worktree has since switched off of would still colour
   * the pane border.
   */
  branch?: string | null;
  /**
   * The worktree's PR (BLOCKING-2 fix), already resolved by the caller via
   * `worktreePrStatus()` — the daemon writes `session.pr` only to a
   * worktree's `isMain` session, so a sibling agent's pane must NOT read
   * `session.pr` directly (it's always empty there). `worktreePrStatus()`
   * already branch-guards internally (D20), so this is `null` whenever the
   * PR was last checked against a branch the worktree has since left.
   */
  pr?: PrStatus | null;
  /**
   * True when this slot renders as a floating tile on the workspace canvas
   * (workspace/workspace-view layoutMode) rather than the classic docked pane.
   * In canvas mode the panes must NEVER steal keyboard focus on mount — the
   * user navigates tiles by clicking, and yanking the caret/IME onto a tile is
   * unwanted (navigation-focus-change). Classic mode focuses on a non-touch
   * device.
   */
  canvasMode?: boolean;
  /** True when the pane is hidden behind the Map overlay (suppresses mark-viewed). */
  obscured?: boolean;
  /** Shown in the agent bar before the name (a Vibe chat's way back). The pane has this one bar only. */
  crumb?: ReactNode;
}

/** True while `el` is on screen (always true where there is no IntersectionObserver). */
function useOnScreen(el: HTMLElement | null): boolean {
  const [onScreen, setOnScreen] = useState(true);
  useEffect(() => {
    if (!el || typeof IntersectionObserver === "undefined") return undefined;
    const io = new IntersectionObserver((entries) => setOnScreen(entries.some((e) => e.isIntersecting)));
    io.observe(el);
    return () => io.disconnect();
  }, [el]);
  return onScreen;
}

/**
 * Agent view for one pane slot.
 *
 * The `TerminalPane` is **permanently mounted** at a stable React tree position
 * (Decision 14 / docs/agent-guide/workspace-layout.md § Terminal). When the active agent is a JSON
 * session it is passed `sessionId={null}` (no TTY stream) and hidden via CSS,
 * while the `ChatPane` — mounted right beside it — becomes visible. Switching a
 * tab between a TTY and a JSON agent therefore only flips props/visibility; it
 * never unmounts the terminal, so it cannot recreate the ghost-stream remount
 * bug fixed in 9dc10ef.
 */
export function AgentPaneSlot({ api, sessionId, session, branch = null, pr = null, canvasMode = false, obscured = false, crumb }: AgentPaneSlotProps) {
  const isJson = session?.channel === "json";
  // Read = the pane is on screen and not obscured by the Map overlay; a hidden tab stays mounted off screen.
  const [slotEl, setSlotEl] = useState<HTMLDivElement | null>(null);
  useMarkViewed(sessionId, useOnScreen(slotEl) && !obscured && !!session);

  // `session.state` (not `.lifecycleState`) — the live `session:state` WS
  // handler (useServerSync.ts) only patches `.state` on the session object;
  // `.lifecycleState` is only ever set from the initial REST fetch (or by the
  // dev-only state-simulation panel, which patches both, masking this in
  // manual testing). Reading `.lifecycleState` here left both the border
  // color below and this terminal-live check permanently stuck on whatever
  // value the session had on page load. WorkspaceCanvas.tsx already reads
  // `.state` for the same reason — match it.
  const isTerminal = !isJson && !!session;
  // Terminal busy for the pane's dialog busy block. Same live resolution as the
  // sidebar/TerminalPane (`sessionStates[id] ?? session.state` — docs/STATUS-INDICATORS.md);
  // ChatPane writes the Rich Chat side (turn active + queued count) itself.
  const liveState =
    useWorkspaceStore((s) => (sessionId ? s.sessionStates[sessionId] : undefined)) ?? session?.state;
  const terminalLive = isTerminal && liveState !== "exited" && liveState !== "done";

  const sessionPermissions = useSessionPermissions(
    api,
    isTerminal && sessionId ? sessionId : undefined,
    isTerminal && terminalLive,
  );
  const hasPendingApproval = session
    ? isNeedsApproval(liveState!, session.pendingApprovals, session.stateReason)
    : false;
  useEffect(() => {
    if (!sessionId || !isTerminal) return undefined;
    usePaneDialogs.getState().setBusy(sessionId, {
      busy: liveState === "working" || hasPendingApproval,
      queued: 0,
    });
    return () => usePaneDialogs.getState().clearBusy(sessionId);
  }, [sessionId, isTerminal, liveState, hasPendingApproval]);
  // The only client copy of this Terminal agent's scheduled sends (one fetch +
  // one subscribe per pane). It keeps running after the agent exits so the
  // inline strip below can still show a pending or failed row. The Rich Chat
  // side is `ChatPane`'s own call (it passes `null` while hidden).
  const scheduleSessionId = isTerminal ? sessionId : null;
  const { rows: scheduledRows, hideSent: hideScheduledSent } = useScheduledSends(api, scheduleSessionId);
  const [editingScheduled, setEditingScheduled] = useState<EditingScheduled | null>(null);
  const editScheduledAnchorRef = useRef<HTMLButtonElement | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const reattachRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    setScheduleError(null);
    setEditingScheduled(null);
  }, [sessionId]);
  const reportScheduleError = (e: unknown) =>
    setScheduleError(apiErrorText(e, "Couldn't update the scheduled message."));
  const scheduleErrorLine = scheduleError ? (
    <div className="sched-strip-error" role="alert">
      <span style={{ flex: 1 }}>{scheduleError}</span>
      <button
        type="button"
        className="sched-strip__action"
        aria-label="Dismiss error"
        onClick={() => setScheduleError(null)}
      >
        ✕
      </button>
    </div>
  ) : null;
  const renderScheduleStrip = () =>
    session && sessionId ? (
      <ScheduleStrip
        variant="inline"
        rows={scheduledRows}
        api={api}
        sessionId={sessionId}
        sessionLive={liveState !== "exited" && liveState !== "done"}
        agentName={sessionLabel(session)}
        onHideSent={hideScheduledSent}
        onError={reportScheduleError}
        onEdit={(id, row, anchor) => {
          editScheduledAnchorRef.current = anchor;
          setEditingScheduled({ id, row });
        }}
      />
    ) : null;

  const modes = useModesStore((st) => st.modes);
  // Same colored-rectangle treatment as a workspace tile (WorkspaceCanvas.tsx's
  // `.workspace-canvas__tile--<status>`), on the pane's own chrome — this
  // component is shared by the classic single-agent-pane view AND direct
  // sessions (no tile header to host a StatusDot dot in either case), so a
  // border is the only "colored rectangle" surface available here.
  const showAgentStatusBorders = useWorkspaceStore((s) => s.showAgentStatusBorders);
  // D20 — branch-guard the PR the same way WorkspaceCanvas/LeftSidebar do: a
  // PR only colours the border while it was last checked against this
  // session's worktree's CURRENT branch. `branch` is null for a direct
  // (worktree-less) session, which correctly suppresses the PR unconditionally.
  // `pr` is already resolved per-worktree by the caller (BLOCKING-2 fix) —
  // NOT read off `session.pr` directly, since the daemon only ever writes
  // `pr` to a worktree's `isMain` session and this pane may host a sibling.
  const sessionPr = pr && branch && pr.prBranch === branch ? pr : null;
  const status =
    session && showAgentStatusBorders
      ? resolveStatusClass(sessionStatus(liveState!, session.pendingApprovals, session.stateReason), sessionPr)
      : null;
  return (
    <div ref={setSlotEl} className={`agent-pane-slot${status ? ` agent-pane-slot--${status}` : ""}`}>
      <div
        className="agent-pane-slot__terminal"
        style={isJson ? { display: "none" } : { flex: 1, minHeight: 0, display: "flex", flexDirection: "column", position: "relative" }}
      >
        <TerminalPane
          api={api}
          sessionId={isJson ? null : sessionId}
          session={isJson ? undefined : session}
          centeredColumn={isTerminal}
          focusOnMount={!canvasMode}
          reattachRef={reattachRef}
        />
        {/* After TerminalPane in the tree (its position must never move), above it on screen (CSS order). */}
        {isTerminal ? (
          <div className="agent-pane-top">
            <AgentBar
              api={api}
              session={session!}
              variant="terminal"
              crumb={crumb}
              attach={terminalLive ? <TerminalAttachmentUpload api={api} session={session!} /> : null}
              control={terminalLive ? <ScheduleButton api={api} session={session!} rows={scheduledRows} /> : null}
              menu={<ChatOptionsButton sessionId={sessionId} variant="terminal" />}
              account={<SessionAccountSwitch api={api} session={session!} cli={sessionCli(session!, modes)} />}
            />
            {/* A Terminal agent has no composer to carry its account state: one strip under the bar. */}
            {session!.type === "agent" && liveState !== "drafting" ? (
              <AccountBanner api={api} session={session!} compact />
            ) : null}
            {terminalLive && hasPendingApproval ? (
              <div className="perm-term-waiting tcol" role="status">
                <span className="perm-term-waiting__mark" aria-hidden="true">!</span>
                <span className="perm-term-waiting__text">
                  <strong>Waiting for approval in the terminal.</strong> Answer it below.
                </span>
              </div>
            ) : null}
            {terminalLive ? (
              <TerminalPermissionStrip
                api={api}
                session={session!}
                permissions={sessionPermissions}
                liveState={liveState}
                onRestarted={() => reattachRef.current?.()}
              />
            ) : null}
            {/* Kept after the agent ends, so a pending or failed row stays visible and cancellable. */}
            {renderScheduleStrip()}
            {scheduleErrorLine}
          </div>
        ) : null}
      </div>
      <ChatPane api={api} session={isJson ? session : undefined} visible={!!isJson} focusOnMount={!canvasMode} crumb={crumb} />
      {/* Last sibling, conditionally rendered inside: never shifts the (permanently
          mounted) TerminalPane/ChatPane tree positions above. */}
      <PaneDialogHost api={api} sessionId={sessionId} session={session} />
      {sessionId && isTerminal ? (
        <RescheduleHost
          api={api}
          sessionId={sessionId}
          editing={editingScheduled}
          anchorRef={editScheduledAnchorRef}
          onClose={() => setEditingScheduled(null)}
        />
      ) : null}
    </div>
  );
}
