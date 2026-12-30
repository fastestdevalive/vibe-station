import type { CSSProperties } from "react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, ChevronLeft, ChevronRight, EllipsisVertical, History, Minus, Plus, RotateCcw, Shield, Type } from "lucide-react";
import { api } from "@/api";
import { ChannelToggleButton } from "@/components/chat/ChannelToggleButton";
import { PreviousSessionsList } from "@/components/layout/PreviousSessionsList";
import { useDemoEnv, useEventTargets, usePortalRoot, useViewportWidth } from "@/context/DemoEnv";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { listPredecessors, resolveSupersededChain } from "@/lib/sessionVisibility";
import { saveLayoutItem } from "@/lib/saveLayout";
import { sessionLabel } from "@/lib/sessionLabel";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { chatFontVars } from "./chatFontVars";
import { useChannelSwitch, type PaneBusy } from "./useChannelSwitch";
import { AskCaveat } from "@/components/permissions/AskCaveat";
import { PermissionPicker } from "@/components/permissions/PermissionPicker";
import { useSessionPermissions } from "@/components/permissions/useSessionPermissions";
import { inheritOptionProps, levelLabel } from "@/components/permissions/permissionLabels";
import { apiErrorText } from "@/lib/apiErrorText";
import { usePermissionsStore } from "@/store/permissionsStore";
import type { PermissionChoice } from "@/api/types";
import { AddToSpaceMenu } from "@/components/spaces/AddToSpaceMenu";
import { TerminateAgentDialog } from "@/components/agent/TerminateAgentDialog";
import { useOpenSubagent } from "@/components/chat/useOpenSubagent";
import { useAgentActions, type AgentAction } from "@/hooks/useAgentActions";
import { useAgentPane } from "@/components/layout/agentPanes";
import { ADD_AGENT, PaneAgentList, PaneMenuItems, isPaneView, type PaneMenuView } from "./PaneMenuItems";
import "./chat-options.css";
import { runCommand } from "@/lib/commands";

/** Text-size step (shared with the old pane buttons) and the store's clamp (0.75 .. 1.5). */
export const FONT_STEP = 0.05;
export const FONT_MIN = 0.75;
export const FONT_MAX = 1.5;

type View = "menu" | "previous" | "permissions" | "report" | "report-vibe" | "space" | PaneMenuView;

interface ChatOptionsButtonProps {
  /** The agent session of THE pane this button sits in (never "the last active agent"). */
  sessionId: string | null;
  /** Trigger look: the pane control it sits beside (find button / Schedule button). */
  variant: "chat" | "terminal";
  /** The pane's own turn + queue state (Rich Chat): gates the Terminal switch on a running turn OR queued/edited turns. */
  paneBusy?: PaneBusy;
}

/** True while the daemon connection is up (the switch is off, with a reason, otherwise). */
function useOnline(): boolean {
  const [state, setState] = useState(() => api.getConnectionState());
  useEffect(() => api.subscribeConnection(setState), []);
  return state === "online";
}

const FOCUSABLE = "[data-co-item]:not([aria-disabled='true']):not(:disabled)";

/**
 * The pane's one "⋮" menu: text size, the Terminal <-> Rich Chat switch, Permissions (terminal agents),
 * Previous sessions and, under "Agent", the actions on this agent (`useAgentActions`). It sits in the agent
 * bar of the session it acts on. The menu is portaled with `position: fixed`, 4px below the trigger with
 * right edges aligned; phones get the same content as a bottom sheet. Second levels replace the menu in the
 * same box; Esc goes back one level before it closes.
 */
export function ChatOptionsButton({ sessionId, variant, paneBusy }: ChatOptionsButtonProps) {
  const isMobile = useIsMobile();
  const [open, onOpenChange] = useState(false);
  const [view, setView] = useState<View>("menu");
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const switchOpenRef = useRef<(() => void) | null>(null);
  const demoEnv = useDemoEnv();
  const portalRoot = usePortalRoot();
  const viewportW = useViewportWidth();
  const { doc } = useEventTargets();
  const online = useOnline();

  const liveState = useWorkspaceStore((s) => (sessionId ? s.sessionStates[sessionId] : undefined));
  const scale = useWorkspaceStore((s) => s.terminalFontScale);
  const bumpFont = useWorkspaceStore((s) => s.bumpTerminalFont);
  const resetFont = useWorkspaceStore((s) => s.resetTerminalFont);
  const sessions = useServerStore((s) => s.sessions);
  const worktrees = useServerStore((s) => s.worktrees);
  const globalDefault = usePermissionsStore((s) => s.globalDefault);
  const session = sessions.find((s) => s.id === sessionId && s.type === "agent") ?? null;
  const sessionWorktree = session?.worktreeId
    ? worktrees.find((w) => w.id === session.worktreeId)
    : undefined;
  const inheritProps = inheritOptionProps(sessionWorktree, globalDefault);
  const state = session ? (liveState ?? session.state) : undefined;

  const headId = session ? resolveSupersededChain(session.id, sessions) : null;
  const preds = headId ? listPredecessors(headId, sessions) : [];
  const viewingEarlier = !!session && headId !== session.id;
  const channelSwitch = useChannelSwitch({ api, session, state, online, viewingEarlier, paneBusy });
  const isTerminalAgent = !!session && session.channel !== "json";
  const perms = useSessionPermissions(api, isTerminalAgent ? session.id : undefined, isTerminalAgent);
  const [permSaving, setPermSaving] = useState(false);
  const [permError, setPermError] = useState<string | null>(null);
  const openOther = useOpenSubagent(session ?? undefined);
  const agent = useAgentActions(api, session, openOther);
  const pane = useAgentPane(session?.id);
  // The place on screen; none on phones, which have no layout to save.
  const place = useToolsBaseStore((s) => s.base);
  const save = isMobile ? null : saveLayoutItem(place);
  const agentRows: AgentAction[] = agent.actions.flatMap((a) =>
    a.key === "add-to-space" && save ? [a, { key: "save-space", ...save }] : [a],
  );
  // Desktop has no other button for it; phones keep theirs in the top bar.
  if (!isMobile) {
    const end = agentRows.findIndex((a) => a.confirm === "terminate");
    const search = { key: "search", label: "Search anything…", run: () => void runCommand("quickOpen") };
    agentRows.splice(end < 0 ? agentRows.length : end, 0, search);
  }
  const [terminating, setTerminating] = useState(false);

  // The menu is portaled out of the pane, so it carries the pane's scaled font tokens itself.
  const fontStyle = chatFontVars(scale, false) as CSSProperties;
  const enabled = session !== null;
  const percent = Math.round(scale * 100);
  const atMin = scale <= FONT_MIN + 1e-6;
  const atMax = scale >= FONT_MAX - 1e-6;

  const close = useCallback(
    (refocus: boolean) => {
      onOpenChange(false);
      setView("menu");
      if (refocus) triggerRef.current?.focus({ preventScroll: true });
    },
    [onOpenChange],
  );

  // Switching agent (or losing it) closes the menu.
  const lastSessionId = useRef(session?.id ?? null);
  useEffect(() => {
    if (lastSessionId.current !== (session?.id ?? null)) {
      lastSessionId.current = session?.id ?? null;
      if (open) close(false);
    }
  }, [session?.id, open, close]);
  useEffect(() => {
    if (open && !enabled) close(false);
  }, [open, enabled, close]);
  useEffect(() => {
    if (!open) return undefined;
    let raf: number;
    const onDown = (e: MouseEvent) => {
      raf = requestAnimationFrame(() => {
        const t = e.target as Node;
        if (!menuRef.current?.contains(t) && !triggerRef.current?.contains(t)) close(false);
      });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Capture phase: beat the tools-pane Esc handler so one Esc closes only this menu.
      e.stopPropagation();
      if (view !== "menu") setView("menu");
      else close(true);
    };
    doc.addEventListener("mousedown", onDown as EventListener);
    doc.addEventListener("keydown", onKey as EventListener, true);
    return () => {
      doc.removeEventListener("mousedown", onDown as EventListener);
      doc.removeEventListener("keydown", onKey as EventListener, true);
      cancelAnimationFrame(raf);
    };
  }, [open, view, doc, close]);

  // Focus the first item when the menu (or its second level) appears.
  useLayoutEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true });
  }, [open, view]);

  function toggle() {
    if (!enabled) return;
    if (open) {
      close(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const k = demoEnv.demo && demoEnv.scale > 0 ? demoEnv.scale : 1;
      setPos({ top: rect.bottom / k + 4, right: viewportW - rect.right / k });
    }
    setView("menu");
    onOpenChange(true);
  }

  function onMenuKeyDown(e: React.KeyboardEvent) {
    const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (items.length === 0) return;
    e.preventDefault();
    const i = items.indexOf(menuRef.current!.ownerDocument.activeElement as HTMLElement);
    let next = 0;
    if (e.key === "ArrowDown") next = i < 0 ? 0 : (i + 1) % items.length;
    else if (e.key === "ArrowUp") next = i < 0 ? items.length - 1 : (i - 1 + items.length) % items.length;
    else if (e.key === "End") next = items.length - 1;
    items[next]?.focus({ preventScroll: true });
  }

  const switchOff = !channelSwitch || channelSwitch.disabledReason !== null;

  function choose(a: AgentAction) {
    if (a.disabled) return;
    if (a.submenu) {
      setView(a.submenu);
      return;
    }
    close(false);
    if (a.confirm === "terminate") setTerminating(true);
    else a.run?.();
  }

  const head = (label: string) => (
    <>
      <button
        type="button"
        role="menuitem"
        className="chat-options__item chat-options__item--head"
        data-co-item
        onClick={() => setView("menu")}
      >
        <ChevronLeft size={14} />
        <span>{label}</span>
      </button>
      <hr className="chat-options__sep" />
    </>
  );

  const body =
    view === "menu" && session ? (
      <>
        <div className="chat-options__title" aria-hidden="true">
          <span className="chat-options__ellip">
            {sessionLabel(session)}
            {viewingEarlier ? ", earlier session" : ""}
          </span>
        </div>
        <div className="chat-options__row" role="group" aria-label="Text size">
          <Type size={14} />
          <span>Text size</span>
          <span className="chat-options__stepper">
            <button
              type="button"
              className="icon-btn chat-options__step"
              data-co-item
              aria-label="Smaller"
              title="Smaller"
              disabled={atMin}
              onClick={() => bumpFont(-FONT_STEP)}
            >
              <Minus size={14} />
            </button>
            <span className="chat-options__pct" aria-live="polite">
              {percent}%
            </span>
            <button
              type="button"
              className="icon-btn chat-options__step"
              data-co-item
              aria-label="Larger"
              title="Larger"
              disabled={atMax}
              onClick={() => bumpFont(FONT_STEP)}
            >
              <Plus size={14} />
            </button>
            <button
              type="button"
              className="icon-btn chat-options__step"
              data-co-item
              aria-label="Reset to 100%"
              title="Reset to 100%"
              disabled={scale === 1}
              onClick={resetFont}
            >
              <RotateCcw size={14} />
            </button>
          </span>
        </div>
        {channelSwitch ? (
          <>
            <hr className="chat-options__sep" />
            <button
              type="button"
              role="menuitem"
              className="chat-options__item"
              data-co-item
              aria-disabled={switchOff}
              onClick={() => {
                if (switchOff) return;
                close(false);
                switchOpenRef.current?.();
              }}
            >
              <ArrowLeftRight size={14} />
              <span>{channelSwitch.label}</span>
              {channelSwitch.meta ? <span className="chat-options__count">{channelSwitch.meta}</span> : null}
            </button>
            {channelSwitch.disabledReason && !channelSwitch.meta ? (
              <div className="chat-options__why">{channelSwitch.disabledReason}</div>
            ) : null}
          </>
        ) : null}
        {isTerminalAgent ? (
          <>
            <hr className="chat-options__sep" />
            <button
              type="button"
              role="menuitem"
              className="chat-options__item"
              data-co-item
              onClick={() => {
                setPermError(null);
                setView("permissions");
              }}
            >
              <Shield size={14} />
              <span>Permissions</span>
              <span className="chat-options__count">
                {perms
                  ? perms.cannotAskReason
                    ? "Auto-approve · can't ask"
                    : levelLabel(perms.effective.level)
                  : "Loading…"}
                <ChevronRight size={14} />
              </span>
            </button>
          </>
        ) : null}
        <button type="button" role="menuitem" className="chat-options__item" data-co-item onClick={() => setView("previous")}>
          <History size={14} />
          <span>Previous sessions</span>
          <span className="chat-options__count">
            {preds.length > 0 ? preds.length : "None"}
            <ChevronRight size={14} />
          </span>
        </button>
        {pane ? <PaneMenuItems pane={pane} onView={setView} onDone={() => close(false)} /> : null}
        <hr className="chat-options__sep" />
        <div className="chat-options__caption">Agent</div>
        {agentRows.map((a) => (
          <Fragment key={a.key}>
            {a.dividerBefore ? <hr className="chat-options__sep" /> : null}
            <button
              type="button"
              role="menuitem"
              className={`chat-options__item${a.danger ? " chat-options__item--danger" : ""}`}
              data-co-item
              aria-disabled={a.disabled || undefined}
              onClick={() => choose(a)}
            >
              <span className="chat-options__ellip">{a.label}</span>
              {a.hint || a.submenu ? (
                <span className="chat-options__count">
                  {a.hint}
                  {a.submenu ? <ChevronRight size={14} /> : null}
                </span>
              ) : null}
            </button>
          </Fragment>
        ))}
      </>
    ) : session && (view === "report" || view === "report-vibe") ? (
      <>
        {head(`${sessionLabel(session)} reports to`)}
        {(view === "report" ? agent.reportTargets : agent.vibeTargets).map((t) => (
          <button
            key={t.id}
            type="button"
            role="menuitem"
            className="chat-options__item"
            data-co-item
            onClick={() => {
              close(true);
              agent.reportTo(t.id);
            }}
          >
            <span className="chat-options__ellip">{sessionLabel(t)}</span>
          </button>
        ))}
      </>
    ) : session && isPaneView(view) ? (
      <>
        {head(ADD_AGENT[view].label)}
        {pane ? <PaneAgentList pane={pane} side={ADD_AGENT[view].side} onDone={() => close(false)} /> : null}
      </>
    ) : session && view === "space" ? (
      <>
        {head("Add to space")}
        <AddToSpaceMenu api={api} member={{ kind: "session", sessionId: session.id }} onClose={() => close(true)} />
      </>
    ) : session && view === "permissions" ? (
      <>
        <button
          type="button"
          role="menuitem"
          className="chat-options__item chat-options__item--head"
          data-co-item
          onClick={() => setView("menu")}
        >
          <ChevronLeft size={14} />
          <span>Permissions</span>
        </button>
        <hr className="chat-options__sep" />
        <div style={{ padding: "4px 6px" }}>
          <PermissionPicker
            value={perms?.permissionChoice ?? "inherit"}
            inheritLabel={inheritProps.inheritLabel}
            inheritDetail={inheritProps.inheritDetail}
            disabled={permSaving || !perms}
            onChange={(choice: PermissionChoice) => {
              setPermError(null);
              setPermSaving(true);
              void api
                .patchSessionPermissions(session.id, choice)
                .then((snap) => {
                  usePermissionsStore.getState().applySnapshot(snap);
                })
                .catch((err) => {
                  setPermError(apiErrorText(err, "Couldn't update permissions."));
                })
                .finally(() => {
                  setPermSaving(false);
                });
            }}
          />
          {perms?.askCaveat && perms.effective.level === "ask" && !perms.cannotAskReason ? (
            <AskCaveat text={perms.askCaveat} />
          ) : null}
          {perms?.needsRestart ? (
            <div className="chat-options__why" style={{ paddingTop: 6 }}>
              Restart the terminal agent to apply this change.
            </div>
          ) : null}
          {permError ? (
            <div className="chat-options__why" role="alert" style={{ color: "var(--fg-danger)", paddingTop: 6 }}>
              {permError}
            </div>
          ) : null}
        </div>
      </>
    ) : session ? (
      <>
        <button
          type="button"
          role="menuitem"
          className="chat-options__item chat-options__item--head"
          data-co-item
          onClick={() => setView("menu")}
        >
          <ChevronLeft size={14} />
          <span>Previous sessions</span>
        </button>
        <hr className="chat-options__sep" />
        {preds.length === 0 ? (
          <div className="chat-options__empty">
            <div className="chat-options__empty-title">No previous sessions</div>
            <div className="chat-options__empty-note">
              When you start fresh or switch provider, the old session is kept here.
            </div>
          </div>
        ) : (
          <div className="chat-options__list">
            <PreviousSessionsList
              api={api}
              activeSession={session}
              sessions={sessions}
              onOpen={(id) => useWorkspaceStore.getState().setActiveSession(id)}
              onNavigate={() => close(true)}
            />
          </div>
        )}
      </>
    ) : null;

  const menu =
    open && session && (isMobile || pos) ? (
      isMobile ? (
        <>
          <div className="chat-options__scrim" onClick={() => close(false)} />
          <div
            className="chat-options chat-options--sheet"
            role="menu"
            aria-label="Chat options"
            ref={menuRef}
            style={fontStyle}
            onKeyDown={onMenuKeyDown}
          >
            <div className="chat-options__grab" />
            {body}
          </div>
        </>
      ) : (
        <div
          className="chat-options"
          role="menu"
          aria-label="Chat options"
          ref={menuRef}
          data-view={view}
          onKeyDown={onMenuKeyDown}
          style={{ ...fontStyle, position: "fixed", top: pos!.top, right: pos!.right, zIndex: 4000 }}
        >
          {body}
        </div>
      )
    ) : null;

  return (
    <>
      <button
        type="button"
        className={`agent-bar__ib chat-options-btn chat-options-btn--${variant}${enabled ? "" : " chat-options-btn--dim"}`}
        aria-label="Chat options"
        title={
          enabled
            ? `Chat options: text size, ${variant === "terminal" ? "Rich Chat" : "terminal"}, previous sessions, agent actions`
            : "Open an agent first"
        }
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={!enabled}
        ref={triggerRef}
        onClick={toggle}
      >
        <EllipsisVertical size={14} aria-hidden />
      </button>
      {terminating && session ? (
        <TerminateAgentDialog
          api={api}
          session={session}
          subagentCount={agent.subagentCount}
          onClose={() => setTerminating(false)}
        />
      ) : null}
      {/* The switch's dialogs outlive the menu that opens them. */}
      {session && channelSwitch ? (
        <ChannelToggleButton
          api={api}
          sessionId={session.id}
          hideTrigger
          openRef={switchOpenRef}
          {...channelSwitch.toggleProps}
        />
      ) : null}
      {menu ? createPortal(menu, portalRoot) : null}
    </>
  );
}
