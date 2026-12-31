/** Every sidebar row menu. The open one is `ui.menu`; dialogs it opens belong to `LeftSidebar`. */
import { Archive, ChevronLeft, Eye, EyeOff, Pin, Plus, Save, Trash2 } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import type { Folder, Project, Session, Space, Worktree } from "@/api/types";
import { WallpaperMenuRow } from "@/components/background/WallpaperMenuRow";
import { WorktreePermissionsMenuItem, WorktreePermissionsSubView } from "@/components/permissions/WorktreePermissionsMenuRow";
import { useBulkWorktrees } from "@/components/bulk-worktrees";
import { useServerStore } from "@/hooks/useServerStore";
import { AddToSpaceMenu } from "@/components/spaces/AddToSpaceMenu";
import { createEmptySpace, deleteSpace, duplicateSpace, removeFromSpace } from "@/components/spaces/spaceActions";
import { runCommand } from "@/lib/commands";
import { useAgentActions } from "@/hooks/useAgentActions";
import { useWorkspaceStore } from "@/hooks/useStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { openAppDialog } from "@/lib/appDialogs";
import { openNewAgentDraft } from "@/lib/projectDraft";
import type { DragSource } from "@/components/dnd/types";
import { openBaseInNewWindow } from "@/lib/baseRoutes";
import { copyText } from "@/lib/copyText";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { formatShortcut } from "@/lib/shortcuts";
import { canRemoveMember, ruleCovers } from "@/lib/spaceMembership";
import { mainAgentOf } from "@/lib/sessionVisibility";
import { showToast } from "@/lib/toast";
import { folderListKey, useFoldersStore } from "@/store/foldersStore";
import { useSpacesStore } from "@/store/spacesStore";
import { usePortalRoot } from "@/context/DemoEnv";
import { folderKey, useSidebar } from "./context";
import { MenuItem, PopupMenu } from "./PopupMenu";
import { spaceHref } from "./SpacesSection";

export interface MenuActions {
  close: () => void;
  /** ⌥↑/↓ on a focused row. */
  move: (source: DragSource, delta: -1 | 1) => void;
  deleteWorktree: (w: Worktree) => void;
  terminate: (s: Session) => void;
  archiveProject: (p: Project, rect: DOMRect) => void;
  showArchived: (projectId: string) => void;
  changeIcon: (p: Project) => void;
  focusProject: (p: Project) => void;
  archivedCount: (projectId: string) => number;
}

const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
const newWindowLabel = () => ("__TAURI_INTERNALS__" in window ? "Open in new window" : "Open in new tab");

function fail(fallback: string) {
  return (err: unknown) => showToast(apiErrorText(err, fallback));
}

/** A new draft opens behind the phone drawer, so close it first (a no-op on desktop). */
function newAgent(ui: ReturnType<typeof useSidebar>, request: Parameters<typeof openNewAgentDraft>[1]) {
  ui.closeDrawer();
  void openNewAgentDraft(ui.api, request);
}

/** The worktree or folder rule that pulled an agent into a space. */
function joinedWith(space: Space, session: Session, ui: ReturnType<typeof useSidebar>): string {
  const rule = space.members.find((m) => m.kind !== "session" && ruleCovers(m, session));
  if (!rule) return "a rule";
  if (rule.kind === "folder") return `folder /${rule.dir ?? ""}`;
  const w = ui.worktreeById.get(rule.baseId ?? "");
  return `worktree ${w ? worktreeLabel(w) : (rule.baseId ?? "")}`;
}

function SessionMenu({ session, spaceId, fromPinned, rect, actions }: { session: Session; spaceId?: string; fromPinned?: boolean; rect: DOMRect; actions: MenuActions }) {
  const ui = useSidebar();
  const [view, setView] = useState<"report" | "report-vibe" | "space" | null>(null);
  const live = ui.sessionById.get(session.id) ?? session;
  const agent = useAgentActions(ui.api, live, ui.openAgent);
  // Opened from a member row of a space: its own remove, whichever route is on screen.
  const space = useSpacesStore((s) => (spaceId ? s.spaces.find((x) => x.id === spaceId) : undefined));
  const member = space?.members.find((m) => m.kind === "session" && m.sessionId === live.id);
  const list = space ? agent.actions.filter((a) => a.key !== "space-remove" && a.key !== "space-rule") : agent.actions;
  const actionItem = (a: (typeof list)[number]) => (
    <MenuItem
      key={a.key}
      hint={a.hint}
      submenu={!!a.submenu}
      disabled={a.disabled}
      danger={a.danger}
      dividerBefore={a.dividerBefore}
      icon={a.key === "pin" ? <Pin size={13} aria-hidden fill={live.pinnedAt != null ? "currentColor" : "none"} /> : undefined}
      onClick={() => {
        if (a.submenu) return setView(a.submenu);
        actions.close();
        if (a.confirm === "terminate") actions.terminate(live);
        else a.run?.();
      }}
    >
      {a.label}
    </MenuItem>
  );
  return (
    <PopupMenu rect={rect} label="Session actions" panelAttr="data-sess-menu-panel" triggerAttr="data-sess-menu-trigger" height={260} onClose={actions.close}>
      {view === null ? (
        <>
          {/* Opened from a Pinned row: Unpin comes first. */}
          {fromPinned ? list.filter((a) => a.key === "pin").map(actionItem) : null}
          <MenuItem
            onClick={() => {
              actions.close();
              ui.openAgent(live);
            }}
          >
            Open
          </MenuItem>
          {list.filter((a) => a.confirm !== "terminate" && !(fromPinned && a.key === "pin")).map(actionItem)}
          {space && member && canRemoveMember(member, space.members, live) ? (
            <MenuItem
              onClick={() => {
                actions.close();
                void removeFromSpace(ui.api, space.id, member);
              }}
            >
              {`Remove from ${space.name}`}
            </MenuItem>
          ) : space ? (
            <MenuItem disabled hint="remove that to remove it" onClick={actions.close}>
              {`Joined with ${joinedWith(space, live, ui)}`}
            </MenuItem>
          ) : null}
          {list.filter((a) => a.confirm === "terminate").map(actionItem)}
          {/* A shell has no agent actions; ending it is its one. */}
          {live.type === "terminal" ? (
            <MenuItem
              danger
              dividerBefore
              onClick={() => {
                actions.close();
                actions.terminate(live);
              }}
            >
              Terminate terminal…
            </MenuItem>
          ) : null}
        </>
      ) : (
        <>
          <MenuItem icon={<ChevronLeft size={13} aria-hidden />} onClick={() => setView(null)}>
            Back
          </MenuItem>
          {view === "space" ? (
            <AddToSpaceMenu api={ui.api} member={{ kind: "session", sessionId: live.id }} onClose={actions.close} />
          ) : (
            (view === "report" ? agent.reportTargets : agent.vibeTargets).map((t) => (
              <MenuItem
                key={t.id}
                onClick={() => {
                  actions.close();
                  agent.reportTo(t.id);
                }}
              >
                {sessionLabel(t)}
              </MenuItem>
            ))
          )}
        </>
      )}
    </PopupMenu>
  );
}

function WorktreeMenu({ worktree: snapshot, fromPinned, rect, actions }: { worktree: Worktree; fromPinned?: boolean; rect: DOMRect; actions: MenuActions }) {
  const ui = useSidebar();
  const navigate = useNavigate();
  const portalRoot = usePortalRoot();
  const [view, setView] = useState<"permissions" | "space" | null>(null);
  // Live row, not the snapshot taken when the menu opened: a permission edit in the sub-view shows on Back.
  const w = ui.worktreeById.get(snapshot.id) ?? snapshot;
  const run = (fn: () => void) => () => {
    actions.close();
    fn();
  };
  const pinItem = (
    <MenuItem
      icon={<Pin size={13} aria-hidden fill={w.pinnedAt != null ? "currentColor" : "none"} />}
      onClick={run(() => {
        const pinned = w.pinnedAt != null;
        void (pinned ? ui.api.unpinWorktree(w.id) : ui.api.pinWorktree(w.id))
          .then(() => showToast(pinned ? "Unpinned." : "Pinned to the top of the sidebar."))
          .catch(fail(pinned ? "Couldn't unpin the worktree." : "Couldn't pin the worktree."));
      })}
    >
      {w.pinnedAt != null ? "Unpin" : "Pin to top"}
    </MenuItem>
  );
  return (
    <PopupMenu rect={rect} label="Worktree actions" panelAttr="data-wt-menu-panel" triggerAttr="data-wt-menu-trigger" height={330} onClose={actions.close}>
      {view === "permissions" ? (
        <WorktreePermissionsSubView api={ui.api} worktree={w} onBack={() => setView(null)} />
      ) : view === "space" ? (
        <>
          <MenuItem icon={<ChevronLeft size={13} aria-hidden />} onClick={() => setView(null)}>
            Back
          </MenuItem>
          <AddToSpaceMenu
            api={ui.api}
            member={{ kind: "worktree", baseKind: "worktree", baseId: w.id }}
            agentIds={ui.sessions.filter((s) => s.worktreeId === w.id && s.type === "agent" && !s.supersededBy).map((s) => s.id)}
            onClose={actions.close}
          />
        </>
      ) : (
        <>
          {fromPinned ? pinItem : null}
          <div className="wt-menu__info-row">
            <span className="wt-menu__info-label">ID</span>
            <span className="wt-menu__info-value">
              {w.id} · {w.branch}
            </span>
          </div>
          <MenuItem onClick={run(() => {
            if (ui.isMobile || !mainAgentOf(ui.sessions.filter((s) => s.worktreeId === w.id))) navigate(`/worktree/${w.id}`);
            ui.selectWorktree(w.projectId, w);
          })}>
            Open
          </MenuItem>
          {fromPinned ? null : pinItem}
          <MenuItem onClick={run(() => newAgent(ui, { base: { kind: "worktree", id: w.id, dir: "" } }))}>New agent here…</MenuItem>
          <MenuItem onClick={run(() => newAgent(ui, { base: { kind: "worktree", id: w.id, dir: "" }, anotherFolder: true }))}>New agent in folder…</MenuItem>
          <MenuItem submenu onClick={() => setView("space")}>
            Add to space…
          </MenuItem>
          <WallpaperMenuRow scope={`worktree:${w.id}`} label={w.name ?? w.branch} kind="worktree" onDone={actions.close} />
          <WorktreePermissionsMenuItem worktree={w} onOpenSubView={() => setView("permissions")} />
          <MenuItem onClick={run(() => void ui.api.markWorktreeDone(w.id).catch(fail("Couldn't mark it done.")))}>Mark as done</MenuItem>
          <MenuItem onClick={run(() => void copyText(w.branch, portalRoot))}>Copy branch</MenuItem>
          <MenuItem
            icon={<EyeOff size={13} aria-hidden />}
            onClick={run(() => void ui.api.hideWorktree(w.id).then(() =>
              showToast(`Archived ${worktreeLabel(w)}. Its agents keep running; ${ui.projectById[w.projectId]?.name ?? "the project"} ⋯ › Archived brings it back.`, {
                action: { label: "Undo", run: () => void ui.api.unhideWorktree(w.id).catch(fail("Couldn't unarchive it.")) },
              }),
            ).catch(fail("Couldn't archive the worktree.")))}
          >
            Archive
          </MenuItem>
          <MenuItem danger onClick={run(() => actions.deleteWorktree(w))}>
            Delete worktree…
          </MenuItem>
        </>
      )}
    </PopupMenu>
  );
}

function FolderMenu({ folder: f, rect, actions }: { folder: Folder; rect: DOMRect; actions: MenuActions }) {
  const ui = useSidebar();
  const portalRoot = usePortalRoot();
  const [view, setView] = useState<"space" | null>(null);
  const label = `/${f.dir}`;
  const projectId = f.baseKind === "project" ? f.baseId : (ui.worktreeById.get(f.baseId)?.projectId ?? "");
  const flag = (value: boolean) =>
    ui.api
      .hideFolder({ baseKind: f.baseKind, baseId: f.baseId, dir: f.dir, value })
      .then((next) => useFoldersStore.getState().upsertFolder(next));
  const run = (fn: () => void) => () => {
    actions.close();
    fn();
  };
  const listed = useFoldersStore((s) => s.byBase[folderListKey(f.baseKind, f.baseId)]);
  const current = listed?.find((x) => x.dir === f.dir) ?? f;
  return (
    <PopupMenu rect={rect} label="Folder actions" panelAttr="data-wt-menu-panel" triggerAttr="data-wt-menu-trigger" height={290} onClose={actions.close}>
      {view === "space" ? (
        <>
          <MenuItem icon={<ChevronLeft size={13} aria-hidden />} onClick={() => setView(null)}>
            Back
          </MenuItem>
          <AddToSpaceMenu api={ui.api} member={{ kind: "folder", baseKind: f.baseKind, baseId: f.baseId, dir: f.dir }} onClose={actions.close} />
        </>
      ) : (
        <>
          <MenuItem onClick={run(() => newAgent(ui, { base: { kind: f.baseKind, id: f.baseId, dir: f.dir }, anotherFolder: false }))}>New agent here…</MenuItem>
          <MenuItem onClick={run(() => newAgent(ui, { base: { kind: f.baseKind, id: f.baseId, dir: "" }, anotherFolder: true }))}>New agent in folder…</MenuItem>
          <MenuItem submenu onClick={() => setView("space")}>
            Add to space…
          </MenuItem>
          <MenuItem onClick={run(() => ui.selectFolder(current))}>{ui.isMobile ? "Open dashboard" : "Open"}</MenuItem>
          <MenuItem onClick={run(() => {
            ui.selectFolder(current);
            useWorkspaceStore.getState().setToolPanelTab("files");
          })}>
            Open Files here
          </MenuItem>
          <MenuItem onClick={run(() => {
            const root = f.baseKind === "project" ? ui.projectById[projectId]?.path : undefined;
            void copyText(root ? `${root}/${f.dir}` : f.dir, portalRoot);
          })}>
            Copy path
          </MenuItem>
          <MenuItem
            icon={<EyeOff size={13} aria-hidden />}
            onClick={run(() => void flag(true).then(() =>
              showToast(`Archived ${label}. Its agents keep running; ${ui.projectById[projectId]?.name ?? "the project"} ⋯ › Archived brings it back.`, {
                action: { label: "Undo", run: () => void flag(false).catch(fail("Couldn't unarchive it.")) },
              }),
            ).catch(fail("Couldn't archive the folder.")))}
          >
            Archive folder
          </MenuItem>
        </>
      )}
    </PopupMenu>
  );
}

function ProjectMenu({ project: p, rect, actions }: { project: Project; rect: DOMRect; actions: MenuActions }) {
  const ui = useSidebar();
  const navigate = useNavigate();
  const archived = actions.archivedCount(p.id);
  // The focused project has no Projects heading, so its own menu starts the bulk actions.
  const focused = useWorkspaceStore((s) => s.sidebarFocusProjectId) === p.id;
  const hasWorktrees = useServerStore((s) => s.worktrees.some((w) => w.projectId === p.id && !w.hiddenAt));
  const enterBulk = useBulkWorktrees((s) => s.enter);
  const startBulk = (action: "archive" | "delete") => {
    // A collapsed sidebar has no list to select in: `hidePanel` toggles, so this opens it.
    if (ui.railed) runCommand("hidePanel");
    enterBulk(action);
  };
  const bulkBusy = useBulkWorktrees((s) => s.job != null && !s.job.finished);
  const run = (fn: () => void) => () => {
    actions.close();
    fn();
  };
  return (
    <PopupMenu rect={rect} label="Project actions" panelAttr="data-proj-menu-panel" triggerAttr="data-proj-menu-trigger" height={focused ? 310 : 250} onClose={actions.close}>
      <MenuItem onClick={run(() => {
        navigate(`/project/${p.id}`);
        ui.closeDrawer();
      })}>
        Open dashboard
      </MenuItem>
      {ui.isMobile ? null : <MenuItem onClick={run(() => actions.focusProject(p))}>Focus the sidebar on it</MenuItem>}
      {ui.isMobile ? null : (
        <MenuItem hint={isMac ? "⌘ click" : "Ctrl click"} onClick={run(() => openBaseInNewWindow({ kind: "project", id: p.id, dir: "" }))}>
          {newWindowLabel()}
        </MenuItem>
      )}
      <WallpaperMenuRow scope={`project:${p.id}`} label={p.name} kind="project" onDone={actions.close} />
      <MenuItem onClick={run(() => actions.changeIcon(p))}>Change icon…</MenuItem>
      <MenuItem icon={<EyeOff size={13} aria-hidden />} onClick={run(() => actions.archiveProject(p, rect))}>
        Archive project
      </MenuItem>
      {archived > 0 ? (
        <MenuItem icon={<Eye size={13} aria-hidden />} onClick={run(() => actions.showArchived(p.id))}>
          {`Archived (${archived})`}
        </MenuItem>
      ) : null}
      {focused && hasWorktrees ? (
        <>
          <MenuItem dividerBefore disabled={bulkBusy} icon={<Archive size={13} aria-hidden />} onClick={run(() => startBulk("archive"))}>
            Archive worktrees…
          </MenuItem>
          <MenuItem danger disabled={bulkBusy} icon={<Trash2 size={13} aria-hidden />} onClick={run(() => startBulk("delete"))}>
            Delete worktrees…
          </MenuItem>
        </>
      ) : null}
    </PopupMenu>
  );
}

function SpaceMenu({ spaceId, rect, actions }: { spaceId: string; rect: DOMRect; actions: MenuActions }) {
  const ui = useSidebar();
  const navigate = useNavigate();
  const space = useSpacesStore((s) => s.spaces.find((x) => x.id === spaceId));
  if (!space) return null;
  const run = (fn: () => void) => () => {
    actions.close();
    fn();
  };
  return (
    <PopupMenu rect={rect} label="Space actions" panelAttr="data-space-menu-panel" triggerAttr="data-space-menu-trigger" height={220} onClose={actions.close}>
      <MenuItem onClick={run(() => navigate(spaceHref(space.id)))}>Open</MenuItem>
      {ui.isMobile ? null : <MenuItem onClick={run(() => openBaseInNewWindow({ kind: "space", id: space.id, dir: "" }))}>{newWindowLabel()}</MenuItem>}
      <MenuItem onClick={run(() => openAppDialog({ kind: "add-agents", spaceId: space.id }))}>Add agents…</MenuItem>
      <MenuItem onClick={run(() => openAppDialog({ kind: "space-name", spaceId: space.id }))}>Rename or change icon…</MenuItem>
      <MenuItem onClick={run(() => void duplicateSpace(ui.api, space))}>
        Duplicate…
      </MenuItem>
      <MenuItem
        danger
        dividerBefore
        onClick={run(() =>
          void deleteSpace(ui.api, space).then(() => {
            const gone = !useSpacesStore.getState().spaces.some((x) => x.id === space.id);
            if (gone && ui.pathname.startsWith(spaceHref(space.id))) navigate("/");
          }),
        )}
      >
        Delete space
      </MenuItem>
    </PopupMenu>
  );
}

function RecentMenu({ rect, actions }: { rect: DOMRect; actions: MenuActions }) {
  const count = useWorkspaceStore((s) => s.recentCount);
  return (
    <PopupMenu rect={rect} label="Recent options" panelAttr="data-recent-menu-panel" triggerAttr="data-recent-menu-trigger" height={160} onClose={actions.close}>
      <div className="wt-menu__info-row">Show</div>
      {([5, 10, "all"] as const).map((n) => (
        <MenuItem
          key={n}
          checked={count === n}
          onClick={() => {
            useWorkspaceStore.getState().setRecentCount(n);
            actions.close();
          }}
        >
          {n === "all" ? "All agents" : `${n} most recent`}
        </MenuItem>
      ))}
      <MenuItem
        dividerBefore
        onClick={() => {
          useWorkspaceStore.getState().setRecentHidden(true);
          actions.close();
          showToast("Recent hidden. Turn it back on from Projects ⋯.");
        }}
      >
        Hide Recent
      </MenuItem>
    </PopupMenu>
  );
}

function NewSpaceMenu({ rect, actions }: { rect: DOMRect; actions: MenuActions }) {
  const ui = useSidebar();
  return (
    <PopupMenu rect={rect} label="New space" panelAttr="data-new-space-panel" triggerAttr="data-new-space-trigger" height={90} onClose={actions.close}>
      <MenuItem
        icon={<Save size={13} aria-hidden />}
        hint={formatShortcut("saveSpace")}
        onClick={() => {
          actions.close();
          runCommand("saveSpace");
        }}
      >
        Save the layout on screen…
      </MenuItem>
      <MenuItem
        icon={<Plus size={13} aria-hidden />}
        onClick={() => {
          actions.close();
          void createEmptySpace(ui.api);
        }}
      >
        Empty, then pick agents…
      </MenuItem>
    </PopupMenu>
  );
}

export function RowMenus({ actions }: { actions: MenuActions }) {
  const { menu } = useSidebar();
  if (!menu) return null;
  switch (menu.kind) {
    case "session":
      return <SessionMenu key={menu.session.id} session={menu.session} spaceId={menu.spaceId} fromPinned={menu.fromPinned} rect={menu.rect} actions={actions} />;
    case "worktree":
      return <WorktreeMenu key={menu.worktree.id} worktree={menu.worktree} fromPinned={menu.fromPinned} rect={menu.rect} actions={actions} />;
    case "folder":
      return <FolderMenu key={menu.folder.dir} folder={menu.folder} rect={menu.rect} actions={actions} />;
    case "project":
      return <ProjectMenu key={menu.project.id} project={menu.project} rect={menu.rect} actions={actions} />;
    case "space":
      return <SpaceMenu key={menu.spaceId} spaceId={menu.spaceId} rect={menu.rect} actions={actions} />;
    case "new-space":
      return <NewSpaceMenu rect={menu.rect} actions={actions} />;
    case "recent":
      return <RecentMenu rect={menu.rect} actions={actions} />;
    default:
      return null;
  }
}
