# Workspace state and reconnect

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[vibe-station system map](../system-map.md)

## Server session state → workspace surfaces

- **Reconnect** — `ws:open` → REST session snapshot → `syncSessionsFromApi` and live event patches. Resolve pane state with `sessionStates[id] ?? session.state`. A stale `lifecycleState` can leave a newly started pane behind the sidebar. [P/synchronization hook](../../../web-ui/src/hooks/useServerSync.ts) · [Live pane state](../../STATUS-INDICATORS.md#session-status-in-a-pane--always-sessionstatesid--sessionstate-never-sessionlifecyclestate)
- **Dashboard status** — Lifecycle is per session. PR state comes from the worktree's main session and drives a PR indicator only if `pr.prBranch === worktree.branch`. [P/PR poller](../../../rust/vst-lifecycle/src/pr_poller.rs) · [Status indicators — the two-axis matrix](../../STATUS-INDICATORS.md)

## Shared document writes → other clients

- **Composer drafts** — `PUT /api/draft-texts/:scope` + `clientId` → the same or incremented `revision` → `DraftTextChanged` only on a real change. Apply the writer's PUT acknowledgement. Ignore its WebSocket echo and revisions already seen. Empty tombstones keep their revisions. [P/draft owner](../../../rust/vst-daemon/src/draft_text/mod.rs) · [P/client reconciliation](../../../web-ui/src/components/draftsync/reconcile.ts)
- **Dashboard layout** — `PUT /api/dashboard-layout` → locked read-merge-prune of `shared_prefs/dashboardLayout` → `DashboardLayoutChanged`. The doc holds expanded-worktree IDs, the projects whose dashboard has "Show direct agents" unchecked, and Home's own `hideDirectAgentsOnHome` flag (independent of the per-project list). Deleting a worktree or project prunes its ID and broadcasts `clientId: null` only when the doc changes. [P/layout owner](../../../rust/vst-daemon/src/dashboard_layout/mod.rs) · [Dashboard layout pref](../workspace-layout.md#dashboard-layout-pref)
- **Base layouts** — `GET/PUT /api/bases/layout?baseKind=&baseId=&dir=` stores opaque versioned JSON for every base (`project`, `worktree`, `vibe`, `space`) in the `layouts` table with `rev` compare-and-set (`409 rev_conflict`) and `clientId` echo suppression (`base:layout`).
- **Spaces, Vibes, Folders, Unread** — `space:upserted|deleted|members`, `vibe:upserted|deleted|external`, `folder:changed`, `session:viewed`, and `session:activity` (`lastTurnEndedAt?`) keep sidebar and workspace state in sync; unread is computed client-side as `lastTurnEndedAt && (!lastViewedAt || lastTurnEndedAt > lastViewedAt)`.
- **Navigate replay** — `POST /api/open` (`as: "folder"`) and `POST /api/spaces/:id/open` emit `navigate` (`projectId?`, `worktreeId?`, `dir?`, `spaceId?`, `newWindow`) and keep the target in a 3 s single-slot replay buffer (`newWindow: false` on replay).
