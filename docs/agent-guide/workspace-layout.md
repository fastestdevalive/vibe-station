# Workspace layout

[Agent / Coding Guidelines](../../AGENTS.md)

---

## Terminal — never unmount TerminalPane during UI transitions

Read [Terminal dock and reaping](../STATUS-INDICATORS.md#terminal-dock-and-reaping) before changing dock visibility, exit handling or shell creation.

**Files:** `web-ui/src/components/layout/Layout.tsx` · `web-ui/src/components/layout/PaneHostLayer.tsx`

### The invariant

`TerminalPane` must stay at the **same React tree position** for the entire lifetime of a worktree session. Any React tree-position change (different parent path, different branch of a conditional) causes an unmount + remount, which:

1. Sends `session:close` to the daemon → kills the current PTY stream.
2. Mounts fresh → sends `session:open` → daemon creates a **new** stream.
3. The old stream is not always cleaned up synchronously; it can linger and keep emitting output.
4. Result: one extra ghost stream per remount. Input echoes N+1 times after N remounts.

This was the root cause of the "double input after fullscreen toggle" bug.

### How fullscreen is implemented (correct approach)

`Layout.tsx` keeps the terminal in its panel slot. `dockWrapper` uses `regionWrapper` to apply
`.pane-viewport-fullscreen` (`position: fixed; inset: 0; z-index: 200`). This covers the viewport
without moving the terminal in the React tree. Classic tools use `fullscreenOverlay`.
The terminal dock and agent pane fullscreen their existing wrappers: never render them in `fullscreenOverlay`, and never render the same pane element from two call sites.

### What to watch for

- **Conditional tree branches:** if terminal appears in two different `if/else` arms at different depths, React will remount it on the branch switch. Use a single render site with prop/style changes instead.
- **Portal traps:** keep the same React render site and portal target node. Switching between inline rendering and a portal, or changing the portal target, remounts its children. See `PaneHostLayer.tsx`.
- **Fullscreen visibility:** keep the terminal rendering in its panel slot while fullscreen is active.
- **`key` prop changes:** changing the `key` on a container that wraps `TerminalPane` forces an unmount. Never derive `key` from `paneFullscreen`.

---

## Desktop base views — splits of tabs (project, worktree, folder, space, vibe)

On desktop these routes (plus Vibes, `/vibes/:id`) render `components/layout/BaseWorkspace` in Layout's `agentPane` slot (`terminalDock` is `null`; `layoutMode`/canvas is ignored). The `/vibes` list is its own page (`VibesPage`), and phones keep the classic dock layout with `TabsStrip` (and `VibePage` for Vibes).

- **Layout** is one row per base (`lib/baseLayout.ts`, `store/baseLayoutStore`); the focused split, active tabs, selected agent and fullscreen are per window. `lib/fitTree.ts` folds splits for a narrow window at render time only.
- **Agent views** (`lib/baseViews.ts`; projects, worktrees and folders, not spaces or Vibes). The shared tree has one group with role `area`. `views` in the same row holds a small tree per view: one agent, or several plus files, diffs and commits that were dragged in. Every other tab is shared.
  - The store keeps the full layout and saves that. `getBaseView`/`useBaseView` return the composed one: the shared tree with the selected agent's view in the area. Its `tabs` still lists every tab; `area` lists the groups on screen in the area. Code that needs the other views' groups reads `getFullBaseView`.
  - Picking an agent changes the view in the area. The shared splits stay, and panes and pages of views not on screen stay mounted.
  - Terminals, browser pages, devices and artifacts never enter a view; an agent never enters a shared split (`lib/tabPlacement.ts` decides every drop and its label).
  - A project's root has its Dashboard as a view (`v:dashboard`). Worktrees and folders have none.
- **Panes** still live in the route's one `PaneHostLayer`; a split shows one through `PaneOutlet`, so splitting, moving, folding and fullscreen never remount it. Don't render a pane inside `BaseWorkspace`/`SplitTree`. Group focus uses a native `pointerdown` listener (React events from a portaled pane bubble through the React tree, not the DOM).
- **URL ↔ store ↔ tabs** is mapped only by `components/layout/useBaseBridge` (the old URL-sync hooks are off for these views). The focused tab wins; the store and URL mirror it. A base opens on this window's last tab. In a window that has not shown it yet: a project, space or Vibe opens on its Dashboard; a worktree on the agent last opened in this browser (`lastSessionByWorktree`) if its root shows it, else its main agent; a folder on the agent saved as active, else its main or first one. With no agent the area offers a new one. Picking an agent of another view pushes a history entry. A base never auto-creates a terminal or auto-picks an agent. A terminal the layout has not seen starts hidden; code that opens one on purpose calls `revealTerminal` (`store/baseLayoutStore`).
- **Where content opens** (`contentPlacement` in `lib/baseLayout.ts`; terminal splits and the agent area never count): (1) a split already holding a file, diff, commit or artifact tab (the focused one, else the rightmost); (2) else, with two or more splits, the rightmost; (3) else a new split to the right (the same split if there is no room). Rightmost walks the tree: last child of a row, first child of a column. An already open tab is activated where it is; drag and drop and the New tab page's pick ignore the rule.
- **New tab** (`+`) in the agent area of a worktree or project folder creates a draft agent in that view, and at a project's root it opens the full-screen composer; a shared split and spaces show the New tab page, Vibes a new chat. "New terminal" is in the tab menu.
- **A Vibe is a tools-pane context** (its folder, `scope: "vibe"`): `activeVibeContextId` in the store, and `contextKey(s)` is the one key for tools state (Vibe, else worktree, else direct project). Phones have no tools pane beside a Vibe: `?browse=files` opens its files and artifacts full screen (`VibeFilesOverlay`).
- **A draft's folder** comes from `lib/sessionDir` (its `dir` is empty until it starts). A draft already on screen stays while its checkout matches, whatever the folder field says (`keepsDraft`, shared by `reconcile` and `useBaseGuard`).
- **The shared layout syncs tabs between windows.** `openFiles:changed` changes tabs only when it has no `clientId` (`vst files open`/`close`), without moving focus, in folder views too. A preview open never overwrites a pinned file's entry in the open-files list (`setPreviewSlot`, `hooks/contentBridge`).
- **A new session takes the focus only in a worktree view**; elsewhere whatever creates one focuses it itself (`useBaseBridge`).
- **Opening a file never opens a closed tools pane** in split layouts (`showFilesTool`, `lib/toolsPaneView`); "show me the tree" actions still do.
- **× on an agent** takes it out of the view it shares, into its own; an agent alone in its view has no ×. In a space or Vibe × hides it. × on a terminal hides it everywhere. A hidden tab keeps running; terminating is in the tab menu. There is no list of hidden tabs, so each kind needs its own way back: the Terminal command (rail button, shortcut, Quick open) and "Show hidden terminal(s)" in the tab and agent ⋮ menus un-hide **all** hidden terminals of the base; an agent comes back from its sidebar row or the space's Dashboard.
- **A split whose only tab is an agent has no strip** (not in Vibes). `BaseWorkspace` publishes the split in `components/layout/agentPanes`, and the agent bar (`useAgentPaneBar`) then has the drag handle, tab menu, fullscreen and ×, and takes dropped tabs like a strip. While a tab is dragged its own spot stays marked, and a drop there (`HERE` in `lib/tabPlacement.ts`) changes nothing. A draft's bar (`DraftAgentBar`) has a "Draft options" ⋮ for a new tab and discard instead of ×. A desktop `/draft/*` page with a place has no global top bar: that bar is its top row (`draftTopRow` in `routes/Workspace.tsx`).
- **Drag feel.** A dragged agent is one chip at the pointer (`dnd/AgentChip`). Each workspace has one drop highlight (`DropHighlight`); a handler's `lands` says where the drop will really put things (`lib/dropLanding.ts`). After a drop or close, `armGlide` / `playGlide` (`lib/paneGlide.ts`) animate the split frames only, holding their content at its final size: never animate a pane's content size, or a terminal refits every frame.
- The actions chip reserve is taken by the top-right split's strip, or by the agent bar that stands in for it.
- **Fullscreen in the agent area** follows the selected agent; showing shared content ends it.
- **Place names** come from `lib/placeLabel.ts`: the worktree's name, `/dir` for a folder, the project for a direct agent. The agent bar always starts with the place, as a plain label (only an icon when several agents are side by side). A subagent's bar says it inside the back link, `‹ place / parent`, which is one control. Lists that mix places (space tabs, Pinned, Spaces rows, Add agents, Quick open; desktop only) put the place before agents called main and agents whose parent lives elsewhere (`listPlace`).
- **A worktree opened from the sidebar, Quick open or a dashboard** on desktop shows the agent last shown there, else its main agent (`openingAgentOf`). Phones select the worktree instead. The sidebar lists a worktree's agents only while it is selected and has more than one (or has folders). A folder row does the same with its own agents. Nothing expands or collapses either by hand, and a search opens every match.
- **A new subagent has no server draft**, only draft text under the scope `subagent:<parentId>`. `useSubagentDrafts` makes its sidebar row (nested under the parent) while its composer is open and for as long as it has text; the parent's worktree or folder lists its agents while that composer is on screen. Vibe chats get no such row.
- **Save layout as space** (`lib/saveLayout.ts`) is in the agent's ⋮ menu and every tab menu, Dashboard included; not in Vibes or on phones.
- **"Hide done"** keeps the rows of the agents on screen on desktop (`useAgentsOnScreen`).

## Tools rail — a stable sibling of the main column, never a wrapper

**Files:** `web-ui/src/components/layout/Layout.tsx` · `ToolsRailColumn.tsx`

`ToolsRailColumn` is a trailing child of `#workspace-layout` (phones: each `ToolPanel` carries its own
vertical rail instead). It must stay a *sibling* of the main column: wrapping or reparenting
`topRow`/the agent `PanelGroup` changes its tree path and remounts `TerminalPane` (see "Terminal" above).
It renders only while the tools pane is shown (`showRail`), and Layout marks that with `data-rail` on
`#workspace-layout`. Its Terminal button runs `toggleTerminal` and shows only where desktop splits are on screen (not in Vibes, not on phones). Its head cell is an empty 35px spacer under the actions chip's toggle (below).
`Layout.test.tsx` asserts `agentChildMounts === 1` across hide/show, orientation and fullscreen; keep it
green. Both `Layout` returns sit under the same `TopActionsProvider` with `#workspace-layout` at child index 1
**and `paneHostLayer` at index 3** (the dashboard return holds a `{null}` in the regions return's
`fullscreenOverlay` slot) so `div.app-shell`/the sidebar and every live agent/terminal pane do not remount on
dashboard <-> worktree navigation; keep a test (`Layout.test.tsx`) if you add a child before `paneHostLayer`.

---

## Connection dot / toggle chip — one stable box, hosts only reserve its width

**Files:** `web-ui/src/context/TopActionsContext.tsx` · `components/layout/TopActionsSlot.tsx` · `Layout.tsx` · `styles/workspace.css` (`.top-actions-anchor`, `.top-bar-floating-actions`, `.actions-host__reserve`)

The chip renders exactly once: `Layout` renders `<TopActionsOwner zones>` as the LAST child of
`#workspace-layout`, an absolute top-right box (`main`'s chrome: `--bg-elevated`, 1px left border, 6px
bottom-left radius, soft shadow) that is never re-parented, so it never remounts, moves or hides during
tools / rail / list transitions (hidden only by `#workspace-layout[data-pane-fullscreen]`). Do not portal
it into rows, do not add transition holds (visibility/opacity timers, `data-*-transition` attributes) and
do not measure it: portaling it into rows remounted it on every host change, and the transition hold that hid that was the flicker.

Panes mount `ActionsHost`/`ToolActionsHost`/`ModeHeaderActionsHost` in their top row. The registry picks
the ONE row under the chip (`reserveHost()`), whose empty `.actions-host__reserve` span takes the chip's
width from tokens (`--top-actions-w` = 60px: connection dot, toggle; minus the rail's 36px under `[data-rail]`, plus the offline
pill). Pane controls (layout toggle, Fullscreen) portal into the host's pane span by scope; on phones an
open side-by-side list's header carries them (`listHostsPane`). A new tool tab must mount a
`ToolActionsHost` in its header bar; a new top-row item must stay left of the reserve. Desktop has no "..." menu; the phone top bar's is
portaled to `usePortalRoot()` (`position: fixed`) because host rows clip overflow.

The chip is an overlay: anything that ends up at the top-right of `#workspace-layout` is under it unless its row reserves. **New header row** that can be the window's top-right row: put the `actions-row` class on it and mount `ToolActionsHost`/`ActionsHost` as its LAST item, in a zone listed in Layout's `zones` (a new pane kind = a new `GroupZone` + `HOST_PRIORITY` entry). Without a host its right end silently slides under the chip. **New button in the chip:** add it in `WorkspaceActions` AND bump the button count in `--top-actions-w` (`workspace.css`) and `CHIP_W` (`anchorCss.test.ts`), and re-check `FILES_LEFT_PANE_MIN_WIDTH_DESKTOP` (`lib/layoutSizes.ts`; `anchorCss.test.ts` fails if the open list's header no longer fits beside the chip's reserve); the count test in `WorkspaceActions.test.tsx` fails until you do. **New tool tab:** mount a `ToolActionsHost` in its header bar (or rely on `ToolPanel`'s host bar). **Docked lists:** the Files list AND the VCS commit list use the one `DockedListLayout` (`components/layout/`: right dock, left-edge handle, persisted size per `sizeKey`: Files keeps its own fields, VCS uses `sizeKey="vcs"` in `listSizeByContext`; phone clamps; phones dock it beside the content exactly like Files, never full-width); a new docked list reuses it (never a second resize/clamp copy) and its header mounts `ModeHeaderActionsHost` (`ListHeaderMode`; `ToolPanel` derives `isPanelOpen`/`filesMode` for it). Shared sizes: `--pane-row-h`/`--tools-toggle-size`/`--tools-rail-col-w` on `.app-shell`, mirrored in `lib/layoutSizes.ts` (`DockedListLayout` is the one owner of the list size var `--list-pane-w/h`); phone breakpoint `MOBILE_QUERY`. **Chat options is NOT in the chip:** `components/chat-options/ChatOptionsButton` (text size, Terminal <-> Rich Chat switch, Previous sessions) sits inside the agent pane and acts on THAT pane's `sessionId` — Rich Chat: immediately left of the in-chat Find button (`.chat-font-overlay`, `ChatPane`); Terminal agent: immediately right of the Schedule button (`AgentPaneSlot` header). Being in the pane it stays visible in pane fullscreen, so `PaneTools` carries no copy; never add it back to the chip (width/`CHIP_W`/`FILES_LEFT_PANE_MIN_WIDTH_DESKTOP` are for one button and the dot). Never render a second toggle; `HOST_PRIORITY` ranks competing hosts.

---

**Offline:** `Layout` draws one `ReconnectOverlay` over the main column (desktop); CSS hides the panes' own `OfflineOverlay` under it, except in pane fullscreen. **Sidebar width:** the stored width is the panel's; the column adds `SIDEBAR_RAIL_W`. Below 1100px the panel folds to the rail through the per-window `sidebarNarrowFolded`, never the persisted flag.

---

## Map view

A second view of a project, worktree, folder, space or Vibe: its branches and agents as a map, with the picked agent's pane beside it. The Tabs/Map switch is in the global status bar (`mod+shift+Y`).

**Files:** `web-ui/src/components/map/` · `store/mapViewStore.ts` · `styles/map.css`, `mapTree.css`, `mapArrows.css` · `components/layout/PaneHostLayer.tsx`

- **Never remount or resize a pane.** The map is drawn over the panes. `PaneHostLayer` keeps its hosts in key order, and the Tabs workspace under the map is hidden with `opacity: 0` and `inert`, never `display: none` or `visibility: hidden` (either makes a terminal refit). Only the agent beside the map is resized, once it settles.
- **Which map.** A worktree or folder shows its project's map, framed on it (`mapKeyForBase`). Tabs or Map is remembered per place, the picked agent and camera per map.
- **Leaving.** Opening a file, diff, page or terminal switches the place to Tabs (`openFromMap.ts`, through `registerOpenContentGuard`). A link to an agent or branch stays on the map. Any new way of opening content from the app must go through one of these.
- **Pipeline.** `model/` builds the scene from the stores and `GET /projects/:id/map`; `layout/` and `routing/` are pure TypeScript with no DOM reads; `render/` draws it. Map and unknown git facts are optional: draw without them.
- **Performance.** Panning and zooming write the transform straight to the DOM (`camera/useCamera.ts`), with no React state. A closed map has no listeners, fetches or frames. `bigMapStaysQuick.test.ts` holds layout and routing under 150 ms for 54 worktrees.
- **Motion** (`motion/`) is DOM-only and off under `prefers-reduced-motion`.
- **Arrows** go lead → subagent, with the head at the subagent, and stay quiet at rest.
- **Mock.** `localStorage["vst-mock-map"] = "1"` seeds stacks, merged branches and reporting lines (`api/mockProjectMap.ts`); `"vst-mock-large-map"` the big one. End-to-end: `e2e/map.spec.ts`.

---

## Dashboard layout pref

`rust/vst-daemon/src/dashboard_layout/` (`DashboardLayoutHandle`) is the single writer of `shared_prefs` key `dashboardLayout`: every PUT runs a locked read-merge-prune against `StoreHandle::worktree_id_set()` and `project_id_set()`, and `spawn_prune_subscriber()` prunes deleted worktrees (`expandedWorktrees`) and deleted projects (`hiddenDirectAgentProjects`) (GC writes carry `clientId: null`). On the client, `dashboardLayoutStore` + `useDashboardLayoutSync` (mounted once in `Workspace.tsx` and `gallery/main.tsx`) is the single source for `dashboardLayout`. The daemon still serves `dashboardGrouping` for older clients; the web UI no longer reads it. The two "Show direct agents" filters live in `dashboardLayout` and are independent: `hideDirectAgentsOnHome` (one flag, Home only) and `hiddenDirectAgentProjects` (per project, project dashboards only).

## Chat tool blocks — spacing, row heights, fonts

**Files:** `web-ui/src/components/chat/{ToolRunSummary,MessageList}.tsx` · `chat/diff/{FileEditBlock.tsx,diff.css}` · `styles/chat.css`

- Rows (run line, tool row, thinking line, edit/creation bar) are `min-height` 24px, 32px under `@media (pointer: coarse), (max-width: 640px)`; they grow with the Aa size, never clip.
- Block-to-block gap (6px web / 8px phone, open or closed) is the virtual row's bottom padding via `chat-vrow--block-gap`, set only when this item and the next are `toolRun`/`thinking`. Prose on either side, the last row, and rows ending a turn keep 12px. Flow (short chats) and virtual lists share the class; the list's flex `gap` is 0.
- Labels use the chat font and size; only real bash commands, search patterns and diff lines are code font. A read row's file name is a `LinkChip` sibling of the fold toggle (never nested in the button; the toggle's `::after` is the row hit area).
