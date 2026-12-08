import { useCallback, useMemo, useRef, useState } from "react";
import { useNavigate, type NavigateFunction } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Project, PrStatus, Session, SessionState, Worktree } from "@/api/types";
import { AccountBadge } from "@/components/accounts/AccountBadge";
import { BUCKET_BY_KEY } from "@/components/dashboard/buckets";
import { DashboardCardGroup } from "@/components/layout/DashboardCardGroup";
import { SessionChip } from "@/components/layout/SessionChip";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useServerStore } from "@/hooks/useServerStore";
import { useSessionBuckets } from "@/hooks/useSessionBuckets";
import { useWorkspaceStore } from "@/hooks/useStore";
import type { DashboardBucket } from "@/lib/bucketForRollup";
import { sessionModeId } from "@/lib/modeIcon";
import { rollupPrSessionsByWorktree, type PrWorktreeGroup } from "@/lib/prWorktreeRollup";
import { buildWorktreeActivityMap, sessionActivityAt, sortByActivity } from "@/lib/sessionActivity";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { worktreePrStatus } from "@/lib/statusColor";
import { needsYouElsewhereAgents } from "@/lib/worktreeCards";
import { sessionStatus } from "@/lib/worktreeStatus";
import { useModeIcon } from "@/store/modesStore";

type KanbanColKey = DashboardBucket;

interface DashboardSessionItemProps {
  session: Session;
  api: ApiInstance;
  projectById: Record<string, Project>;
  worktreeById: Map<string, Worktree>;
  worktreePrById: Map<string, PrStatus | null>;
  sessionStates: Record<string, SessionState>;
  sessions: Session[];
  setActiveWorktree: (projectId: string, worktreeId: string, sessions: Session[]) => void;
  setActiveSession: (sessionId: string) => void;
  navigate: NavigateFunction;
  bucket: KanbanColKey;
  onOpenAgent?: (session: Session) => void;
}

function DashboardSessionItem({
  session: s,
  api,
  projectById,
  worktreeById,
  worktreePrById,
  sessionStates,
  sessions,
  setActiveWorktree,
  setActiveSession,
  navigate,
  bucket,
  onOpenAgent,
}: DashboardSessionItemProps) {
  const modeIconKey = useModeIcon(sessionModeId(s), api, s.modeIcon);
  const liveState = sessionStates[s.id] ?? s.state;
  const status = sessionStatus(liveState);
  const wt = s.worktreeId != null ? worktreeById.get(s.worktreeId) : undefined;
  const sessionPr = wt ? worktreePrById.get(wt.id) ?? null : null;
  const proj = s.projectId != null ? projectById[s.projectId] : undefined;
  const showActivity = (bucket === "working" || bucket === "needs-you") && s.channel === "json";
  const chipActivity = {
    activityAt: sessionActivityAt(s),
    lastTool: showActivity ? s.lastTool : null,
    activityIcon: bucket === "working" ? ("progress" as const) : ("kind" as const),
    activityTense: bucket === "needs-you" ? ("past" as const) : ("present" as const),
  } as const;
  const waitingElsewhere = bucket !== "needs-you" && liveState === "waiting_for_human";

  if (!wt) {
    const href = s.projectId ? `/project/${s.projectId}/${s.id}` : `/session/${s.id}`;
    return (
      <div
        className="dashboard-card-shell"
        data-needs-you-elsewhere={waitingElsewhere ? "true" : undefined}
      >
        <SessionChip
          status={status}
          pr={sessionPr}
          sessionLabel={sessionLabel(s)}
          projectLabel={proj?.name}
          groupLabel={proj?.name ? `project · ${proj.name}` : "project"}
          isDirect={true}
          modeIconKey={modeIconKey ?? undefined}
          accountMark={<AccountBadge session={s} api={api} />}
          channel={s.channel}
          {...chipActivity}
          href={href}
          onClick={() => navigate(href)}
        />
      </div>
    );
  }

  const sessionsForWt = sessions.filter((s2) => s2.worktreeId === wt.id);
  const href = `/worktree/${wt.id}`;
  const groupLabel = proj?.name ? `${wt.branch} · ${proj.name}` : `${wt.branch} · ${wt.id}`;

  return (
    <div
      className="dashboard-card-shell"
      data-needs-you-elsewhere={waitingElsewhere ? "true" : undefined}
    >
      <SessionChip
        status={status}
        pr={sessionPr}
        sessionLabel={sessionLabel(s)}
        worktreeLabel={worktreeLabel(wt)}
        projectLabel={proj?.name ?? wt.projectId}
        groupLabel={groupLabel}
        isDirect={false}
        modeIconKey={modeIconKey ?? undefined}
        accountMark={<AccountBadge session={s} api={api} />}
        channel={s.channel}
        {...chipActivity}
        href={href}
        onClick={() => {
          if (onOpenAgent) {
            onOpenAgent(s);
            return;
          }
          // Open THIS agent's tab, not the worktree's default session
          // (mirrors WorktreeDashboardBody.openAgent).
          setActiveWorktree(wt.projectId, wt.id, sessionsForWt);
          setActiveSession(s.id);
          navigate(href);
        }}
      />
    </div>
  );
}

function DashboardWorktreePrItem({
  worktree: wt,
  prSessions,
  projectById,
  worktreePrById,
  sessions,
  sessionStates,
  setActiveWorktree,
  navigate,
  api,
  activityAt,
  onOpenAgent,
}: {
  worktree: Worktree;
  activityAt: string | null;
  prSessions: Session[];
  projectById: Record<string, Project>;
  worktreePrById: Map<string, PrStatus | null>;
  sessions: Session[];
  sessionStates: Record<string, SessionState>;
  setActiveWorktree: (projectId: string, worktreeId: string, sessions: Session[]) => void;
  navigate: NavigateFunction;
  api: ApiInstance;
  onOpenAgent?: (session: Session) => void;
}) {
  const sessionsForWt = sessions.filter((s) => s.worktreeId === wt.id);
  const mainSession = prSessions.find((s) => s.isMain) ?? prSessions[0];
  const modeIconKey = useModeIcon(
    mainSession ? sessionModeId(mainSession) : null,
    api,
    mainSession?.modeIcon,
  );
  const liveState = mainSession ? (sessionStates[mainSession.id] ?? mainSession.state) : "idle";
  const status = sessionStatus(liveState);
  const pr = worktreePrById.get(wt.id) ?? null;
  const proj = projectById[wt.projectId];
  const href = `/worktree/${wt.id}`;
  const agentLabel = mainSession ? sessionLabel(mainSession) : (wt.name && wt.name !== wt.branch ? wt.name : "main");
  const hasWaiting = prSessions.some((s) => (sessionStates[s.id] ?? s.state) === "waiting_for_human");

  return (
    <div
      key={wt.id}
      className="dashboard-card-shell"
      data-needs-you-elsewhere={hasWaiting ? "true" : undefined}
    >
      <SessionChip
        status={status}
        pr={pr}
        sessionLabel={agentLabel}
        worktreeLabel={worktreeLabel(wt)}
        projectLabel={proj?.name ?? wt.projectId}
        groupLabel={proj?.name ?? "project"}
        modeIconKey={modeIconKey ?? undefined}
        accountMark={mainSession ? <AccountBadge session={mainSession} api={api} /> : undefined}
        channel={mainSession?.channel}
        activityAt={activityAt ?? mainSession?.createdAt ?? wt.createdAt}
        href={href}
        onClick={() => {
          if (onOpenAgent && mainSession) {
            onOpenAgent(mainSession);
            return;
          }
          setActiveWorktree(wt.projectId, wt.id, sessionsForWt);
          navigate(href);
        }}
      />
    </div>
  );
}

export interface AgentsDashboardBodyProps {
  api: ApiInstance;
  projectFilter?: string;
  worktreeOnly?: boolean;
  view: "list" | "kanban";
  showFinished: boolean;
  extraElsewhere?: { count: number; onJump: () => void };
  /**
   * Opens a worktree agent's own tab. Project Overview passes Workspace's
   * `handleAgentCreated` (selects the worktree, then the session, then
   * navigates); without it the body selects worktree + session itself.
   */
  onOpenAgent?: (session: Session) => void;
  /** Empty-state copy (Overview passes its own when it already lists direct agents). */
  emptyText?: string;
}

const DEFAULT_EMPTY_TEXT = "No agent sessions yet. Add a project with the CLI.";

/** Agents-mode dashboard body shared by Home and Project Overview. */
export function AgentsDashboardBody({
  api,
  projectFilter,
  worktreeOnly,
  view,
  showFinished,
  extraElsewhere,
  onOpenAgent,
  emptyText = DEFAULT_EMPTY_TEXT,
}: AgentsDashboardBodyProps) {
  const navigate = useNavigate();
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const setActiveWorktree = useWorkspaceStore((s) => s.setActiveWorktree);
  const setActiveSession = useWorkspaceStore((s) => s.setActiveSession);
  const isMobile = useIsMobile();

  const projectById = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  const worktreeById = useMemo(() => new Map(worktrees.map((w) => [w.id, w])), [worktrees]);
  const worktreePrById = useMemo(() => {
    const map = new Map<string, PrStatus | null>();
    for (const wt of worktrees) {
      const sessionsForWt = sessions.filter((s) => s.worktreeId === wt.id);
      map.set(wt.id, worktreePrStatus(sessionsForWt, wt.branch));
    }
    return map;
  }, [worktrees, sessions]);

  const buckets = useSessionBuckets(projectFilter, { worktreeOnly });
  const worktreeActivity = useMemo(() => buildWorktreeActivityMap(sessions), [sessions]);

  const { working, needsYou, idle, pr, finished } = useMemo(
    () => ({
      working: sortByActivity(buckets.working, sessionActivityAt),
      needsYou: sortByActivity(buckets.needsYou, sessionActivityAt),
      idle: sortByActivity(buckets.idle, sessionActivityAt),
      pr: buckets.pr,
      finished: sortByActivity(buckets.finished, sessionActivityAt),
    }),
    [buckets],
  );

  const rolledUpPr = useMemo(
    () =>
      sortByActivity(rollupPrSessionsByWorktree(pr, worktreeById), (g: PrWorktreeGroup) =>
        worktreeActivity.get(g.worktree.id),
      ),
    [pr, worktreeById, worktreeActivity],
  );

  const elsewhere = useMemo(
    () => needsYouElsewhereAgents(buckets, sessionStates, showFinished),
    [buckets, sessionStates, showFinished],
  );
  const totalElsewhere = elsewhere + (extraElsewhere?.count ?? 0);

  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollToElsewhere = () => {
    if (elsewhere > 0) {
      const el = bodyRef.current?.querySelector<HTMLElement>('[data-needs-you-elsewhere="true"]');
      el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      el?.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
      return;
    }
    extraElsewhere?.onJump();
  };

  const [expandedCols, setExpandedCols] = useState<Record<string, boolean>>({});

  const renderDashboardItem = useCallback(
    (s: Session, bucket: KanbanColKey) => (
      <DashboardSessionItem
        key={s.id}
        bucket={bucket}
        session={s}
        api={api}
        projectById={projectById}
        worktreeById={worktreeById}
        worktreePrById={worktreePrById}
        sessionStates={sessionStates}
        sessions={sessions}
        setActiveWorktree={setActiveWorktree}
        setActiveSession={setActiveSession}
        navigate={navigate}
        onOpenAgent={onOpenAgent}
      />
    ),
    [
      api,
      projectById,
      worktreeById,
      worktreePrById,
      sessionStates,
      sessions,
      setActiveWorktree,
      setActiveSession,
      navigate,
      onOpenAgent,
    ],
  );

  const renderDashboardWorktreeItem = useCallback(
    (group: PrWorktreeGroup) => (
      <DashboardWorktreePrItem
        key={group.worktree.id}
        activityAt={worktreeActivity.get(group.worktree.id) ?? null}
        worktree={group.worktree}
        prSessions={group.sessions}
        projectById={projectById}
        worktreePrById={worktreePrById}
        sessions={sessions}
        sessionStates={sessionStates}
        setActiveWorktree={setActiveWorktree}
        navigate={navigate}
        api={api}
        onOpenAgent={onOpenAgent}
      />
    ),
    [
      projectById,
      worktreePrById,
      sessions,
      sessionStates,
      setActiveWorktree,
      navigate,
      api,
      worktreeActivity,
      onOpenAgent,
    ],
  );

  const headerText = (colKey: KanbanColKey, label: string, count: number) =>
    colKey === "needs-you" && totalElsewhere > 0 ? (
      <>
        <span>{label}</span>
        <button type="button" className="wbody__elsewhere" onClick={scrollToElsewhere}>
          {count}, and {totalElsewhere} elsewhere
        </button>
      </>
    ) : (
      label
    );

  const renderSection = <T,>(
    sectionKey: KanbanColKey,
    label: string,
    items: T[],
    idOf: (item: T) => string,
    renderItem: (item: T) => React.ReactNode,
    activityOf: (item: T) => string | null | undefined,
  ) => (
    <DashboardCardGroup
      key={sectionKey}
      as="section"
      className="dashboard-section"
      header={<div className="dashboard-section__label">{headerText(sectionKey, label, items.length)}</div>}
      items={items}
      idOf={idOf}
      activityOf={activityOf}
      renderItem={renderItem}
      expanded={!!expandedCols[sectionKey]}
      onExpand={() => setExpandedCols((prev) => ({ ...prev, [sectionKey]: true }))}
    />
  );

  const renderKanbanCol = <T,>(
    colKey: KanbanColKey,
    items: T[],
    idOf: (item: T) => string,
    renderItem: (item: T) => React.ReactNode,
    activityOf: (item: T) => string | null | undefined,
  ) => {
    const config = BUCKET_BY_KEY[colKey];
    const Icon = config.icon;
    return (
      <DashboardCardGroup
        key={colKey}
        className={`dashboard-kanban__col dashboard-kanban__col--${config.colClass}`}
        header={
          <div className="dashboard-kanban__col-header">
            <span className="dashboard-kanban__col-title">
              <Icon size={13} className="dashboard-kanban__col-icon" aria-hidden="true" />
              {headerText(colKey, config.label, items.length)}
            </span>
            <span className="dashboard-kanban__col-count">{items.length}</span>
          </div>
        }
        items={items}
        idOf={idOf}
        activityOf={activityOf}
        renderItem={renderItem}
        expanded={!!expandedCols[colKey]}
        onExpand={() => setExpandedCols((prev) => ({ ...prev, [colKey]: true }))}
      />
    );
  };

  const sessionId = (s: Session) => s.id;
  const groupId = (g: PrWorktreeGroup) => g.worktree.id;
  const sessionAt = (s: Session) => sessionActivityAt(s);
  const groupAt = (g: PrWorktreeGroup) => worktreeActivity.get(g.worktree.id);

  return (
    <div ref={bodyRef}>
      {isMobile || view === "list" ? (
        <>
          {working.length > 0
            ? renderSection("working", "working", working, sessionId, (s) => renderDashboardItem(s, "working"), sessionAt)
            : null}

          {needsYou.length > 0 || totalElsewhere > 0
            ? renderSection("needs-you", "needs you", needsYou, sessionId, (s) => renderDashboardItem(s, "needs-you"), sessionAt)
            : null}

          {idle.length > 0
            ? renderSection("idle", "idle", idle, sessionId, (s) => renderDashboardItem(s, "idle"), sessionAt)
            : null}

          {rolledUpPr.length > 0
            ? renderSection("pr", "pr created", rolledUpPr, groupId, (g) => renderDashboardWorktreeItem(g), groupAt)
            : null}

          {showFinished && finished.length > 0
            ? renderSection("finished", "finished", finished, sessionId, (s) => renderDashboardItem(s, "finished"), sessionAt)
            : null}

          {working.length === 0 &&
          needsYou.length === 0 &&
          totalElsewhere === 0 &&
          idle.length === 0 &&
          rolledUpPr.length === 0 &&
          (!showFinished || finished.length === 0) ? (
            <p className="dashboard-empty">{emptyText}</p>
          ) : null}
        </>
      ) : (
        <div className={`dashboard-kanban${showFinished ? " dashboard-kanban--with-finished" : ""}`}>
          {renderKanbanCol("working", working, sessionId, (s) => renderDashboardItem(s, "working"), sessionAt)}
          {renderKanbanCol("needs-you", needsYou, sessionId, (s) => renderDashboardItem(s, "needs-you"), sessionAt)}
          {renderKanbanCol("idle", idle, sessionId, (s) => renderDashboardItem(s, "idle"), sessionAt)}
          {renderKanbanCol("pr", rolledUpPr, groupId, (g) => renderDashboardWorktreeItem(g), groupAt)}
          {showFinished
            ? renderKanbanCol("finished", finished, sessionId, (s) => renderDashboardItem(s, "finished"), sessionAt)
            : null}
        </div>
      )}
    </div>
  );
}
