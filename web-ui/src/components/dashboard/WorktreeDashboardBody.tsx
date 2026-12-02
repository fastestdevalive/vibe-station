import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { DashboardCardGroup } from "@/components/layout/DashboardCardGroup";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import {
  bucketCards,
  buildWorktreeCards,
  isNeedsYouElsewhere,
  needsYouElsewhere,
  type CardBucket,
  type WorktreeCardModel,
} from "@/lib/worktreeCards";
import { WorktreeCard } from "./WorktreeCard";
import { BUCKETS, BUCKET_BY_KEY } from "./buckets";
import "./worktreeCard.css";

export interface WorktreeDashboardBodyProps {
  api: ApiInstance;
  projectFilter?: string;
  view: "list" | "kanban";
  showFinished: boolean;
  isMobile: boolean;
}

/** How long after the last touch the order stays frozen. */
const TOUCH_FREEZE_MS = 2000;

const cardId = (c: WorktreeCardModel) => c.key;

/**
 * Worktrees-grouping dashboard body (Decision 12): one card per worktree and
 * per direct agent, bucketed by the rolled-up status. Reads the same stores as
 * `useSessionBuckets`; the card model is `lib/worktreeCards.ts`.
 *
 * Order freezes while the pointer is over a group (`DashboardCardGroup`) and,
 * here only, while focus is inside the body or a touch is in progress.
 */
export function WorktreeDashboardBody({
  api,
  projectFilter,
  view,
  showFinished,
  isMobile,
}: WorktreeDashboardBodyProps) {
  const navigate = useNavigate();
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const setActiveWorktree = useWorkspaceStore((s) => s.setActiveWorktree);
  const setActiveSession = useWorkspaceStore((s) => s.setActiveSession);

  const cards = useMemo(
    () => buildWorktreeCards({ projects, worktrees, sessions, sessionStates, projectFilter }),
    [projects, worktrees, sessions, sessionStates, projectFilter],
  );
  const byBucket = useMemo(() => bucketCards(cards), [cards]);
  const elsewhere = useMemo(() => needsYouElsewhere(cards), [cards]);

  // ── Focus-within / touch freeze ─────────────────────────────────────────
  const [frozen, setFrozen] = useState(false);
  const frozenAt = useRef<Map<string, string | null> | null>(null);
  const touchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardsRef = useRef(cards);
  cardsRef.current = cards;

  const freeze = useCallback(() => {
    if (frozenAt.current == null) {
      frozenAt.current = new Map(cardsRef.current.map((c) => [c.key, c.activityAt]));
    }
    setFrozen(true);
  }, []);
  const thaw = useCallback(() => {
    frozenAt.current = null;
    setFrozen(false);
  }, []);
  useEffect(
    () => () => {
      if (touchTimer.current) clearTimeout(touchTimer.current);
    },
    [],
  );

  // While frozen a card keeps the activity time it had at freeze start, so the
  // group's activity ordering cannot move it; cards that appear later sort live.
  const activityOf = useCallback(
    (c: WorktreeCardModel) =>
      frozen && frozenAt.current?.has(c.key) ? frozenAt.current.get(c.key) : c.activityAt,
    [frozen],
  );

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const openWorktree = useCallback(
    (card: WorktreeCardModel) => {
      const wt = card.worktree;
      if (wt) {
        setActiveWorktree(
          wt.projectId,
          wt.id,
          sessions.filter((s) => s.worktreeId === wt.id),
        );
        navigate(`/worktree/${wt.id}`);
        return;
      }
      const s = card.agents[0];
      if (s) navigate(s.projectId ? `/project/${s.projectId}/${s.id}` : `/session/${s.id}`);
    },
    [navigate, sessions, setActiveWorktree],
  );

  const openAgent = useCallback(
    (card: WorktreeCardModel, session: Session) => {
      const wt = card.worktree;
      if (wt) {
        setActiveWorktree(
          wt.projectId,
          wt.id,
          sessions.filter((s) => s.worktreeId === wt.id),
        );
        setActiveSession(session.id);
        navigate(`/worktree/${wt.id}`);
        return;
      }
      openWorktree(card);
    },
    [navigate, openWorktree, sessions, setActiveSession, setActiveWorktree],
  );

  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollToElsewhere = () => {
    const el = bodyRef.current?.querySelector<HTMLElement>('[data-needs-you-elsewhere="true"]');
    el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    el?.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
  };

  const renderCard = (c: WorktreeCardModel) => (
    <div
      className="dashboard-card-shell"
      data-needs-you-elsewhere={isNeedsYouElsewhere(c) ? "true" : undefined}
    >
      <WorktreeCard card={c} api={api} onOpenWorktree={openWorktree} onOpenAgent={openAgent} />
    </div>
  );

  const countOf = (k: CardBucket) => byBucket[k].length;

  /** Header text of a bucket; "needs you" also reports what waits in other columns. */
  const headerText = (k: CardBucket, label: string) =>
    k === "needs-you" ? (
      <>
        <span>{label}</span>
        {elsewhere > 0 ? (
          <button type="button" className="wbody__elsewhere" onClick={scrollToElsewhere}>
            {countOf(k)}, and {elsewhere} in other columns
          </button>
        ) : null}
      </>
    ) : (
      <span>{label}</span>
    );

  const group = (
    k: CardBucket,
    label: string,
    mode: "list" | "kanban",
  ) => {
    const { icon: Icon, empty, colClass } = BUCKET_BY_KEY[k];
    const items = byBucket[k];
    const isList = mode === "list";
    return (
      <DashboardCardGroup
        key={k}
        as={isList ? "section" : "div"}
        className={
          isList
            ? "dashboard-section"
            : `dashboard-kanban__col dashboard-kanban__col--${colClass}`
        }
        header={
          isList ? (
            <div className="dashboard-section__label">{headerText(k, label)}</div>
          ) : (
            <>
              <div className="dashboard-kanban__col-header">
                <span className="dashboard-kanban__col-title">
                  <Icon size={13} className="dashboard-kanban__col-icon" aria-hidden="true" />
                  {headerText(k, label)}
                </span>
                <span className="dashboard-kanban__col-count">{items.length}</span>
              </div>
              {items.length === 0 ? <p className="wbody__empty">{empty}</p> : null}
            </>
          )
        }
        items={items}
        idOf={cardId}
        activityOf={activityOf}
        renderItem={renderCard}
        expanded={!!expanded[k]}
        onExpand={() => setExpanded((prev) => ({ ...prev, [k]: true }))}
      />
    );
  };

  const listKeys = BUCKETS.filter(
    (b) =>
      (b.key !== "finished" || showFinished) &&
      (countOf(b.key) > 0 || (b.key === "needs-you" && elsewhere > 0)),
  );
  const kanbanBuckets = BUCKETS.filter((b) => b.key !== "finished" || showFinished);

  return (
    <div
      ref={bodyRef}
      className="wbody"
      data-frozen={frozen ? "true" : undefined}
      onFocusCapture={freeze}
      onBlurCapture={(e) => {
        const next = e.relatedTarget as Node | null;
        if (!next || !e.currentTarget.contains(next)) thaw();
      }}
      onTouchStart={() => {
        if (touchTimer.current) clearTimeout(touchTimer.current);
        freeze();
      }}
      onTouchEnd={() => {
        if (touchTimer.current) clearTimeout(touchTimer.current);
        touchTimer.current = setTimeout(thaw, TOUCH_FREEZE_MS);
      }}
      onTouchCancel={() => {
        if (touchTimer.current) clearTimeout(touchTimer.current);
        touchTimer.current = setTimeout(thaw, TOUCH_FREEZE_MS);
      }}
    >
      {isMobile || view === "list" ? (
        <>
          {listKeys.map((b) => group(b.key, b.label, "list"))}
          {listKeys.length === 0 ? (
            <p className="dashboard-empty">No agent sessions yet. Add a project with the CLI.</p>
          ) : null}
        </>
      ) : (
        <div className={`dashboard-kanban${showFinished ? " dashboard-kanban--with-finished" : ""}`}>
          {kanbanBuckets.map((b) => group(b.key, b.label, "kanban"))}
        </div>
      )}
    </div>
  );
}
