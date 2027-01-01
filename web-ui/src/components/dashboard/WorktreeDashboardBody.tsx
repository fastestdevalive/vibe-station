import { sessionPath } from "@/components/sidebar/useSidebarData";
import { frame, selectFromOutside } from "@/components/map/mapNavigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { DashboardCardGroup } from "@/components/layout/DashboardCardGroup";
import { useDashboardLayout } from "@/hooks/useDashboardLayout";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { pathToOpenBase } from "@/lib/baseRoutes";
import {
  bucketCards,
  buildWorktreeCards,
  isNeedsYouElsewhere,
  needsYouElsewhere,
  type CardBucket,
  type WorktreeCardModel,
} from "@/lib/worktreeCards";
import { DirectAgentCard } from "./DirectAgentCard";
import { WorktreeCard } from "./WorktreeCard";
import { BUCKETS, BUCKET_BY_KEY } from "./buckets";
import "./worktreeCard.css";

export interface WorktreeDashboardBodyProps {
  api: ApiInstance;
  projectFilter?: string;
  view: "list" | "kanban";
  /** "type" replaces the status sections with Direct agents and Worktrees, always as a list. Default "status". */
  groupBy?: "status" | "type";
  showFinished: boolean;
  isMobile: boolean;
  /** The screen's "Show direct agents" filter: false leaves out every direct-agent card. Direct
   *  cards are also held back until the shared layout (which stores the filter) has loaded. */
  showDirectAgents?: boolean;
  /** Show the project on line two (true, Home) or no subtitle (false, Overview). */
  showProject?: boolean;
  /** Empty-state copy (replaced by a "hidden by the filter" line when that is the reason). */
  emptyText?: string;
}

/** How long after the last touch the order stays frozen. */
const TOUCH_FREEZE_MS = 2000;

const cardId = (c: WorktreeCardModel) => c.key;

const DEFAULT_EMPTY_TEXT = "No agent sessions yet. Add a project with the CLI.";
const TYPE_SECTIONS = [
  { kind: "direct", label: "Direct agents", empty: "No direct agents" },
  { kind: "worktree", label: "Worktrees", empty: "No worktree agents" },
] as const;
/** Empty-state copy when the "Show direct agents" filter is what left the list empty. */
const DIRECT_HIDDEN_TEXT = "No worktree agents. Direct agents are hidden by the filter.";

/**
 * Home and project dashboard body: worktree cards and direct-agent cards in one
 * list, bucketed by the rolled-up status.
 */
export function WorktreeDashboardBody({
  api,
  projectFilter,
  view,
  groupBy = "status",
  showFinished,
  isMobile,
  showDirectAgents = true,
  showProject = true,
  emptyText = DEFAULT_EMPTY_TEXT,
}: WorktreeDashboardBodyProps) {
  const navigate = useNavigate();
  const projects = useServerStore((s) => s.projects);
  const worktrees = useServerStore((s) => s.worktrees);
  const sessions = useServerStore((s) => s.sessions);
  const sessionStates = useWorkspaceStore((s) => s.sessionStates);
  const setActiveWorktree = useWorkspaceStore((s) => s.setActiveWorktree);
  const setActiveSession = useWorkspaceStore((s) => s.setActiveSession);
  const {
    status: layoutStatus,
    hasDoc,
    disabled: layoutDisabled,
    offline: layoutOffline,
    isExpanded,
    toggleWorktree,
  } = useDashboardLayout();

  const allCards = useMemo(
    () => buildWorktreeCards({ projects, worktrees, sessions, sessionStates, projectFilter }),
    [projects, worktrees, sessions, sessionStates, projectFilter],
  );
  // Until the layout doc lands we don't know whether the filter is unchecked: no flash.
  const filterKnown = hasDoc || layoutStatus !== "loading";
  const cards = useMemo(
    () =>
      filterKnown && showDirectAgents ? allCards : allCards.filter((c) => c.kind !== "direct"),
    [allCards, showDirectAgents, filterKnown],
  );
  // The filter, not an empty project, is what hides these: say so in the empty state.
  const hasVisibleDirect = allCards.some(
    (c) => c.kind === "direct" && (showFinished || c.bucket !== "finished"),
  );
  const directHidden = filterKnown && !showDirectAgents && hasVisibleDirect;
  // Direct cards are held back until the filter is known: no empty state in the meantime.
  const waitingForDirect = !filterKnown && hasVisibleDirect;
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

  const activityOf = useCallback(
    (c: WorktreeCardModel) =>
      frozen && frozenAt.current?.has(c.key) ? frozenAt.current.get(c.key) : c.activityAt,
    [frozen],
  );

  const [moreOpen, setMoreOpen] = useState<Record<string, boolean>>({});

  const openWorktree = useCallback(
    (card: WorktreeCardModel) => {
      const wt = card.worktree;
      if (!wt) return;
      setActiveWorktree(
        wt.projectId,
        wt.id,
        sessions.filter((s) => s.worktreeId === wt.id),
      );
      frame(null, { kind: "worktree", id: wt.id, dir: "" });
      navigate(pathToOpenBase({ kind: "worktree", id: wt.id, dir: "" }));
    },
    [navigate, sessions, setActiveWorktree],
  );

  const openAgent = useCallback(
    (card: WorktreeCardModel, session: Session) => {
      selectFromOutside(session, null);
      const wt = card.worktree;
      if (wt) {
        setActiveWorktree(
          wt.projectId,
          wt.id,
          sessions.filter((s) => s.worktreeId === wt.id),
        );
        setActiveSession(session.id);
        navigate(sessionPath(session));
        return;
      }
      setActiveSession(session.id);
      navigate(sessionPath(session));
    },
    [navigate, sessions, setActiveSession, setActiveWorktree],
  );

  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollToElsewhere = () => {
    const el = bodyRef.current?.querySelector<HTMLElement>('[data-needs-you-elsewhere="true"]');
    el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    el?.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
  };

  const renderCard = (c: WorktreeCardModel) => {
    if (c.kind === "direct") {
      return (
        <div className="dashboard-card-shell">
          <DirectAgentCard
            card={c}
            api={api}
            showProject={showProject}
            onOpen={() => openAgent(c, c.agents[0]!)}
          />
        </div>
      );
    }
    const wtId = c.worktree?.id ?? "";
    // No layout doc we can ever toggle (daemon without the route, or the first
    // fetch failed) => every card expanded, no chevron, so rows stay reachable.
    // While still loading, cards start collapsed until the doc lands.
    const noLayout = layoutStatus === "unsupported" || (layoutStatus === "error" && !hasDoc);
    const collapsed = noLayout ? false : hasDoc ? !isExpanded(wtId) : true;
    return (
      <div
        className="dashboard-card-shell"
        data-needs-you-elsewhere={isNeedsYouElsewhere(c) ? "true" : undefined}
      >
        <WorktreeCard
          card={c}
          api={api}
          onOpenWorktree={openWorktree}
          onOpenAgent={openAgent}
          collapsed={collapsed}
          showChevron={hasDoc && !noLayout}
          chevronDisabled={layoutDisabled}
          chevronDisabledTitle={layoutOffline ? "Offline" : undefined}
          onToggleCollapsed={toggleWorktree}
          showProject={showProject}
        />
      </div>
    );
  };

  const countOf = (k: CardBucket) => byBucket[k].length;

  /** Header text of a bucket; "needs you" also reports what waits elsewhere. */
  const headerText = (k: CardBucket, label: string) =>
    k === "needs-you" ? (
      <>
        <span>{label}</span>
        {elsewhere > 0 ? (
          <button type="button" className="wbody__elsewhere" onClick={scrollToElsewhere}>
            {countOf(k)}, and {elsewhere} elsewhere
          </button>
        ) : null}
      </>
    ) : (
      <span>{label}</span>
    );

  const group = (k: CardBucket, label: string, mode: "list" | "kanban") => {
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
        expanded={!!moreOpen[k]}
        onExpand={() => setMoreOpen((prev) => ({ ...prev, [k]: true }))}
      />
    );
  };

  const typeSection = ({ kind, label, empty }: (typeof TYPE_SECTIONS)[number]) => {
    // Agents running in a subfolder are listed under it, not as direct agents of the root.
    const all = cards.filter((c) => c.kind === kind && !(kind === "direct" && c.agents[0]!.dir));
    const items = showFinished ? all : all.filter((c) => c.bucket !== "finished");
    return (
      <DashboardCardGroup
        key={kind}
        as="section"
        className="dashboard-section"
        header={
          <>
            <div className="dashboard-section__label">
              <span>{label}</span>
            </div>
            {items.length === 0 ? <p className="wbody__empty">{all.length > 0 ? "All finished" : empty}</p> : null}
          </>
        }
        items={items}
        idOf={cardId}
        activityOf={activityOf}
        renderItem={renderCard}
        expanded={!!moreOpen[kind]}
        onExpand={() => setMoreOpen((prev) => ({ ...prev, [kind]: true }))}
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
      {groupBy === "type" ? (
        TYPE_SECTIONS.map(typeSection)
      ) : isMobile || view === "list" ? (
        <>
          {listKeys.map((b) => group(b.key, b.label, "list"))}
          {listKeys.length === 0 && !waitingForDirect ? (
            <p className="dashboard-empty">{directHidden ? DIRECT_HIDDEN_TEXT : emptyText}</p>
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
