# Status indicators — the two-axis matrix

[Agent / Coding Guidelines](../AGENTS.md)

> **This file is the single source of truth for session status colour, glyph, and dashboard
> bucketing.** Any change to `statusColor.ts`, `bucketForRollup`, `StatusDot`, the
> `--status-*`/`--pr-*` tokens, or the `LifecycleState`/`PrStatus` unions **must** update the
> matrix below in the same commit. See [Rule: a status change is a two-file change](#rule-a-status-change-is-a-two-file-change).

Background/rationale: `.vibekit/reports/2026-08-16-pr-detection-broken-root-cause-and-fix.md` (decisions D5, D17–D21).

---

## Two orthogonal axes

| Axis | Field | Values | Written by |
|------|-------|--------|-----------|
| **Lifecycle** — is the agent busy? | `session.lifecycle.state` (`LifecycleState`) | `not_started, working, idle, waiting_for_human, done, exited, drafting` | tmux agents: `rust/vst-lifecycle/src/lifecycle.rs` poller, 1s. Rich Chat: `reconcile_lifecycle_locked` (`rust/vst-agents/src/json_agent_session/lifecycle.rs`). The stale sweeper (`rust/vst-daemon/src/stale/`) *requests* `idle(stale)` — it never writes (see § Stale demotion) |
| **PR** — what happened to the branch? | `session.pr` (`PrStatus`) | `none, draft, open, merged, closed` | `rust/vst-lifecycle/src/pr_poller.rs`, event-driven with a 45 s fallback |

GitLab merge requests (open, draft, merged, and closed — the MR query has no state filter, like GitHub's) populate the same `session.pr` axis as GitHub pull requests, with the same colours and buckets (UI copy may say MR vs PR). A closed draft reads `closed`, not `draft`, on both forges. SSH aliases are resolved before forge classification. Self-managed GitLab hosts need an entry in `VST_GITLAB_ALLOWED_HOSTS` and a matching `host=token` entry in `VST_GITLAB_HOST_TOKENS` (both comma-separated). GitLab.com credentials from `VST_GITLAB_TOKEN`, `GITLAB_TOKEN`, or `glab` apply only to GitLab.com (`altssh.gitlab.com` counts as gitlab.com).

- **Invariant:** each poller writes **only** its own field. Neither ever touches the other's.
  This is what removed the three-writer clobber race — do not reintroduce cross-writes.
- `session.pr.prBranch` records the branch the PR was found on. A PR is only ever rendered when
  `prBranch === worktree.branch` — a stale PR after a branch switch must never colour anything.

### Rich Chat (JSON channel) lifecycle

JSON sessions are not polled. Their lifecycle is **derived**, not sequenced: one function,
`reconcile_lifecycle_locked` (`rust/vst-agents/src/json_agent_session/lifecycle.rs`), recomputes it
from fresh evidence under `lifecycle_lock` every time an input changes, and the single writer
`write_lifecycle_locked` persists it (released sessions write nothing). Inputs:
**drain** (a human/notice turn is running) · **cycle** (out-of-band ACP window open) ·
**hold** (`TaskRegistry::hold()`: live background tasks of the current adapter, plus a registry-owned grace).

**Derivation (no drain running):** `working(background)` iff `cycle_open || holding > 0 || grace_active`;
otherwise `waiting_for_human`. A running drain always owns the lifecycle (reconcile no-ops).

| Write | Reason | Trigger | Returns to `waiting_for_human` |
|-------|--------|---------|-------------------------------|
| `working` | `None` | human turn (send / chat / resubmit / create / scheduled) | turn end: reconcile (see below) |
| `working` | `subagent-notice` | daemon-started "child is waiting" turn | turn end: reconcile |
| `working` | `background` | out-of-band cycle (adapter autonomous cycle, task-notification wake; any event except `plan`) | reconcile: quiet timer AND no live task AND grace expired |
| `working` | `background` | live background task (current adapter) | reconcile: no live task AND grace expired |
| `working` | `background-turn-ended` | as `background`, but the turn's visible `waiting_for_human(None)` is still owed (persisted so a restart can announce it) | reconcile: settles with `waiting_for_human(None)` |

- **Live tasks** (`vst-tasks`): for Claude the adapter itself says what runs. It is asked (`acp_meta`
  `emitRawSDKMessages`) to forward the raw SDK `task_started` / `task_updated` / `task_notification`
  messages as ext notifications; each becomes a persisted, never-rendered `task_signal` row that the
  registry reads as `Confirmed` (running / paused) or `Ended` (done / failed / stopped) for a background
  command **or** subagent. **Authoritative beats probe:** a confirmed task holds on the adapter's state
  and is never probed; a **paused** one does not hold (row stays `running`, reason "Paused — not counted
  as agent work"). The OS probe is only the fallback for a command the adapter never confirmed (older
  adapter, filter ignored, other harness): it holds while a process has the output file open (first probe
  ~2 s, then every 10 s; two consecutive "no writer" results end it as `Done("Exited")`).
  Holds are bounded: **confirmed or alive command / confirmed subagent 60 min from start (visible
  lapse)**; **unverified command (no output path / probe unknown) 10 min since the agent's last event
  (any event except `plan`, in-band or out-of-band), still bounded by the same 60 min-from-start cap**; an
  **unconfirmed background subagent** until its turn's `Result` (`TurnSettled`, kept as a fallback) or the
  10 min nested-inactivity stale bound. A confirmed background subagent ends at its own
  `task_notification`. Stop / Stop-all does **not** release a live command's hold; only closing the
  session or a channel toggle (`release()`) does.
- **Grace:** when the last hold ends *by a structured `Ended` signal, probe death, stale bound, hold
  lapse or adapter replacement*, `working(background)` is kept for 10 s (`TASK_END_GRACE_MS`, stamped by
  the registry in the same mutation) so the task-notification cycle that follows continues `working`
  without a waiting/working flap. Ends the session already knows about (sync-subagent result,
  `TurnSettled` at the turn's `Result`, `turn_ended`) arm **no** grace: the parent is notified right away.
  A task that ended before its own tool result was seen is created already `Done` and never holds.
- **Deferred announcement:** a turn end never writes `waiting_for_human` while a task or cycle is live.
  The visible `waiting_for_human(None)` (which wakes a parent's subagent-notify) is written once, when the
  session truly settles; later settles of the same work use `background-settled`.
- **Lapse is visible:** a task whose hold lapsed stays `running` in the tray with a `reason`
  ("Still running after 60 min..." / "No sign of life for 10 min...") and the chat gets one `Status` row.
  The dot then settles to `waiting_for_human`.
- `plan` is never a lifecycle input (matrix unchanged): a `plan` row extends an already open working window / out-of-band burst (refreshes its heartbeat) and never opens one, writes no "resumed work" marker and does not count as task activity.
- `background` also keeps the 60 s quiet / 10 min heartbeat heuristic for the *cycle* window only
  (the adapter has no cycle-end signal); it never changes `turn_state`.
- `ready`, `background`, `background-turn-ended` and `background-settled` are **invisible to subagent-notify**; `subagent-notice`
  is visible on purpose.
- An adapter that exits while the session is idle (ext-notification channel closes without a release) stales its
  still-running tasks (`Stale("Agent restarted")`, no-op if a newer connection already took over), so a confirmed
  task cannot hold the session for the full cap. `TurnSettled` skips subagents the harness already confirmed;
  a subagent resumed outside a turn (same task id, new tool call id) re-opens and holds again.
- Tasks from a previous adapter epoch (reconnect, model switch, daemon restart) never hold; the tray shows
  them `Stale("Agent restarted")`. A daemon restart settles stale `working(background|background-turn-ended|subagent-notice)`
  rows to `waiting_for_human(background-settled)` at boot; `working(background-turn-ended)` rows settle to
  `waiting_for_human(None)` instead, so the parent still hears the child finished.
- Child `vst` sessions are **not** tasks: they own their lifecycle and report via the notice flow.
- No new values, colours or glyphs: the matrix below is unchanged.

### Stale demotion (`waiting_for_human` -> `idle`, reason `stale`)

- **Rule:** an agent session (`type == "agent"`, not archived) still `waiting_for_human` for
  >= **7 days** (`STALE_NEEDS_YOU_DAYS = 7`, `rust/vst-daemon/src/stale/mod.rs`) becomes
  `idle(reason: "stale")`, `lastTransitionAt = now`.
- **Cadence:** once at boot (after review/schedule boot recovery), then every 10 min; a run already in
  flight makes the next one a no-op. Skipped: terminals, `not_started`/`working`/`idle`/`done`/`exited`/
  `drafting`, archived sessions, and an unparseable/empty/future `lastTransitionAt`.
- **Requester, not a writer:** the sweeper (`rust/vst-daemon/src/stale/`) decides; each lifecycle owner
  writes. tmux agents -> `LifecyclePollerHandle::demote_stale` (the poller stays the sole writer);
  live Rich Chat -> `JsonAgentSession::demote_stale` through `write_lifecycle_locked_if`; unloaded Rich
  Chat rows -> `demote_stale_unloaded` (`vst-agents`, the stored-row counterpart of `boot_sweep`).
- **Every demotion is a store compare-and-set** on `(waiting_for_human, the sweeper's lastTransitionAt)`
  and broadcasts `session:state{state: idle, reason: "stale"}` exactly once. Not demoted (nothing written
  or broadcast): a row that moved on, a session that started/ended a turn after the snapshot, a released
  session, a running/queued turn, an open out-of-band window, a held turn, an owed turn end, a live
  background task, or task grace.
- **Revival:** tmux: pane output change -> `working`; a stable pane leaves `idle` alone (otherwise the 1 s
  poller would re-promote it within 4 s). Rich Chat: any `Working` write (a human turn or out-of-band activity) revives it;
  reconcile holds `idle(stale)` until then, but an owed turn end still writes `waiting_for_human(None)`
  (and clears the flag) — it is never swallowed.
- **Bucketing:** `waiting_for_human` with `none`/`draft`/`closed`/unset PR moves from 🔴 **Needs you** to
  the neutral **Idle** column; with `open`/`merged` it stays in **PR** (colour and bucket unchanged).
  `idle` rows in the matrix below keep their existing colour/bucket; their two known reasons are
  `stale` (this sweeper) and `json-restart-reconcile` (boot recovery of a Rich Chat `working` row).
- **Side effects:** a demotion prunes the child from its parent's subagent notice slot
  (`rust/vst-lifecycle/src/subagent_notify.rs`) — a week-old child must not wake a parent — and marks
  the PR poller dirty (`session:state` -> idle), coalesced into one run. A Rich Chat session that loaded
  *before* the cold CAS holds `last_written == waiting_for_human`, so its next reconcile no-ops (the
  dedup) until the next human turn rewrites the row.
- **Limits (tmux only):** a tmux agent blocked on a pending approval/question is not detectable (no stored
  flag; `terminal_readiness` is a delivery-time pane probe), so it can be demoted while blocked — that is
  the abandoned case, and demotion is reversible and visible as `idle`. Rich Chat has no such gap: a
  pending approval happens inside a running turn, so the stored state is not `waiting_for_human` and a
  loaded session fails the `!running` eligibility check.
- **tmux caveat:** opening/resizing the terminal can redraw the pane, change the hash and move
  `idle -> working -> waiting_for_human` with a fresh 7-day clock (same as today's flapping).
- No new values, colours or glyphs: the matrix below is unchanged.

## The matrix

Dot colour resolved by `resolveStatusClass()` — `web-ui/src/lib/statusColor.ts`.
Bucket resolved by `bucketForRollup()` — `web-ui/src/lib/bucketForRollup.ts`.

| Lifecycle | PR | Dot | Glyph | Home bucket |
|---|---|---|---|---|
| `working` | any (`open`/`merged`/`draft`/`closed`/`none`) | 🟡 yellow | `●` | **Working** |
| `not_started` | any | neutral, dashed | `◐` | **Working** |
| `waiting_for_human` | `open` | 🟢 green | `●` | **PR** |
| `waiting_for_human` | `merged` | 🟣 purple | `●` | **PR** |
| `waiting_for_human` | `draft` / `closed` / `none` / unset | 🔴 red | `!` | **Needs you** |
| `idle` | `open` | 🟢 green | `●` | **PR** |
| `idle` | `merged` | 🟣 purple | `●` | **PR** |
| `idle` | `draft` / `closed` / `none` / unset | neutral | `○` | **Idle** |
| `done` | `open` | 🟢 green | `✓` | **Finished** |
| `done` | `merged` | 🟣 purple | `✓` | **Finished** |
| `done` | `draft` / `closed` / `none` / unset | neutral | `✓` | **Finished** |
| `exited` | `open` | 🟢 green | `×` | **Finished** |
| `exited` | `merged` | 🟣 purple | `×` | **Finished** |
| `exited` | `draft` / `closed` / `none` / unset | neutral, dimmed | `×` | **Finished** |
| `drafting` | any | none | — | *(not shown — configured in DraftComposer)* |

> **`drafting`** — the agent is being configured in the DraftComposer and has not
> started yet (Instant Draft Agent). No dot, no active status, no PR colour. It is
> deliberately absent from the dashboard (both axes): a draft is not open work.
> The lifecycle poller and PR poller skip `drafting` sessions entirely.

**Home bucket union (Phase 6, 6.6):** `"working" | "needs-you" | "idle" | "pr" | "finished"`.
The former single **Waiting** column is split into **Needs you** (`waiting_for_human`, red `!`) and
**Idle** (`idle`, neutral `○`) — mixing them under one "Waiting" label read as a bug (an idle
session sitting under "Waiting" with a neutral dot and no red `!`). Both are shown by default;
only **Finished** hides behind the `dashboard:showFinished` toggle — idle is still open work, not
done.

### Precedence — dot colour (D18, D21, B2)
```
1. done | exited                    → PR colour if any, else neutral   (D21)
2. working                          → "working"            🟡
3. not_started | spawning           → neutral, dashed       ◐          (B2)
4. pr = merged   (branch-matched)   → "pr-merged"          🟣
5. pr = open     (branch-matched)   → "pr-open"            🟢
6. waiting_for_human                → "waiting_for_human"  🔴
7. idle                             → "idle"                neutral
```
- `not_started`/`spawning` wins over any PR on the branch (B2, decided): a session
  that has not started has done nothing, so colouring it by a PR that already exists on
  the branch would misleadingly read as "landed and finished" for a session that never ran.
- A Rich Chat (`json`) session created or reset with **no prompt** never runs a first turn, so it
  is marked `waiting_for_human` (lifecycle `reason: "ready"`) right away instead of staying
  `not_started`/spawning — the chat pane shows a composer, not a "Starting…" placeholder. The
  subagent-notify listener ignores the `ready` transition, so a freshly reset child doesn't wake
  its parent.
- `draft` and `closed` **never** drive colour or bucket — they are informational only.
- `working` beats PR on purpose: if you ask for more work on a branch that already has a PR, the
  in-progress signal is the more current fact.
- PR beats `waiting_for_human` on purpose: an agent idles at its prompt immediately after opening
  a PR, so red would otherwise mask blue permanently.

> **pr.error / pr.errorKind / pr.staleSince** — informational only. Never affects dot colour or
> dashboard bucket. Surfaced in: StatusDot tooltip, VCS panel error row, Dashboard header chip
> (auth/no_credentials/not_found only — `unsupported`/`stale` do not raise it), Doctor Feature group.
> See § PR poll states for the full mapping.

### Precedence — dashboard bucket (D19, split by 6.6)
```
1. done | exited        → Finished     (checked FIRST, unconditionally)
2. working | spawning   → Working
3. pr = open | merged   → PR
4. waiting_for_human    → Needs you
5. idle                 → Idle
6. otherwise            → Finished
```
- **Colour and bucket deliberately disagree for `done`/`exited`** (D21): the dot keeps the PR
  colour so you can see the branch landed, but the card stays in Finished, because `done` is an
  explicit manual user action meaning "I am finished with this". Do not "fix" this to agree.
- `idle` buckets to its own **Idle** column, not Finished — an idle session is open work, not
  done. Before Phase 6 this was merged with `waiting_for_human` into one "Waiting" column, which
  read as a bug (an idle session sitting under "Waiting" with a neutral dot and no red `!`).
  They're now separate columns: 🔴 **Needs you** (`waiting_for_human`, agent explicitly blocked)
  and neutral **Idle** (`idle`, nothing happening). Both are shown by default — only Finished
  hides behind "Show finished".

## PR poll states

`session.pr` is written **only** by `rust/vst-lifecycle/src/pr_poller.rs` (single writer, unchanged by
the poller-redesign). The poller is now **event-driven**: `worktree:created`/`worktree:updated`,
`session:created`, `session:state` → idle/waiting_for_human (a stale demotion's `idle` counts too),
`project:updated`/`project:deleted` and
`POST /api/worktrees/:id/focus` (client opened a worktree) each mark one global key dirty; a burst
collapses into one run, runs start at least 20 s apart, and a fixed 45 s tick is the safety net for
remote-only changes (a merge/review that happens on GitHub). One batched GraphQL request per account
covers every project's branches.

| State | Wire (`session.pr`) | UI cue | Dashboard PR-error chip |
|---|---|---|---|
| PR found | `state: open`/`draft`/`merged`/`closed`, `number`, `url`, `prBranch`, `provider` (`github`/`gitlab`, absent on older rows), no `staleSince` | PR banner / chip | — (not an error) |
| No PR on the branch | `state: none`, no `errorKind`, `prBranch` set | nothing | — |
| **Stale** (transient failure, last value held) | previous `state`/`number`/`url` kept, `staleSince` set | VCS panel: "PR status may be stale — the last lookup failed" | **no** — informational |
| **Unavailable** (no account can see the repo) | `state: none`, `errorKind: not_found` | VCS panel: "Repo not visible to configured accounts" | yes |
| **Signed out** | `state: none`, `errorKind: no_credentials`, `provider` | VCS panel: "No GitHub credentials — run gh auth login" (GitLab: the `glab` equivalent) | yes — once per forge, naming it |
| Token lacks `repo` scope (GitHub) | `state: none`, `errorKind: auth` | VCS panel: "GitHub token can't access this repo" | yes |
| Token rejected or too narrow (GitLab) | `state: none`, `errorKind: auth` | VCS panel: "GitLab token was rejected or can't access this repo" | yes |
| **Unsupported host** (GHE-like, permanent) | `state: none`, `errorKind: unsupported` | VCS panel: "Unsupported forge host — PR/MR status unavailable" | **no** — permanent, never retried |
| Transient, no prior value | nothing written | nothing | — |

- A transient failure (`gh` timeout, 5xx, network) **never** writes a failure state over a good
  value and never writes `no_credentials`; it only sets `staleSince`. `no_credentials` requires a
  clean zero-login credential resolution or every account answering 401 — except GitLab: a 401
  against a configured `VST_GITLAB_HOST_TOKENS` token (any host, gitlab.com included) surfaces
  `errorKind: auth` ("GitLab token rejected or cannot access this repository") instead, and never
  evicts the public account cache. A refused `GITLAB_TOKEN`/`VST_GITLAB_TOKEN` with no `glab`
  sign-in is `auth` too. It stays rejected until a probe succeeds (a throttled or failing re-probe
  does not clear it), and is re-probed at most every 10 minutes (running Doctor probes it at once).
- `errorKind`/`staleSince` remain **informational**: dot colour and dashboard bucket are unchanged
  (the two-axis matrix above still applies). Only `auth`/`no_credentials`/`not_found` raise the
  dashboard header chip — `unsupported` and `stale` deliberately do not. The chip counts worktrees
  for `auth`/`not_found`; `no_credentials` is one item per forge ("sign in to GitLab"). When both
  apply, the sign-in comes first and the count follows it ("…; check access for 2 worktrees").
- `pr_status_equivalent` compares state/number/url/`errorKind`/`prBranch`/`provider` and *whether* the value is
  stale — never the free-text `error`, never `checkedAt` — so error-text churn cannot re-broadcast.
  `provider` is informational: it names the forge and never changes dot colour or bucket.

## Tokens

`web-ui/src/styles/tokens.css` — defined in **both** `[data-theme="dark"]` and
`[data-theme="light"]` blocks. Never a bare hex in a component or another stylesheet.

| Token | dark | light |
|---|---|---|
| `--status-working` | `#eab308` | `#a16207` |
| `--status-waiting` | `#ef4444` | `#dc2626` |
| `--pr-open` | `#22c55e` | `#15803d` |
| `--pr-merged` | `#a371f7` | `#6e40c9` |
| `--pr-draft` | `#8a8a8a` | `#737373` |
| `--pr-closed` | `#7f7f7f` | `#737373` |

- Light `--fg-warning` (text colour for warnings, not a status dot) is `#92600a`.
- Per-theme is mandatory: a single hex fails light-mode contrast (dark-theme `#22c55e` on white ≈
  2.1:1 vs the ≥3:1 bar for non-text UI).
- Non-colour cues that must survive any recolour: `tile--spawning { border-style: dashed }`,
  `tile--exited { opacity: .9 }`.

## Where each surface reads from

| Surface | File | Notes |
|---|---|---|
| Sidebar rows | `LeftSidebar.tsx` (4 `<StatusDot>` sites) | worktree rows roll up per worktree; the sidebar's session rows are both direct-session sites, hardcoded to `pr={null}` — a direct session never has a worktree to show a PR for |
| Dashboard cards | `DashboardPanel.tsx` | one card per non-archived agent session (Phase 6) for the `working`/`needs-you`/`idle`/`finished` buckets — **except** the `pr` bucket, which rolls up to one card per worktree (dashboard-polish, 2026-09) — see below |
| Dashboard card status carrier | `SessionChip.tsx` (renders the `.acard` agent card, `AgentCard.css`: head = agent icon + stretched name link, path row `project / branch` or project + `project` pill, time top-right of the head on every card; footer band only when there is an activity label or a PR chip) | **No status glyph on the card.** The card shows the AGENT icon (`ModeIcon`); the status category is carried by the kanban column / list section heading (`bucketForRollup`). The state resolves via `sessionStates[id] ?? session.state` and is exposed only as the icon's `aria-label`/`title` (`status: <resolved class>`). No new colours. Sidebar rows, canvas tile borders and agent pane borders are unchanged and still use `StatusDot`/`--status-*`. The band activity label (last tool call, Rich Chat Working/Needs-you only; terminal agents get no band and no empty slot) is informational: it never affects colour or bucket. Agents-mode direct-agent pill reads `project` |
| Dashboard worktree cards (Projects & worktrees grouping) | `WorktreeDashboardBody.tsx`, `WorktreeCard.tsx`, `ProjectCard.tsx`, model in `lib/worktreeCards.ts` | One card per worktree plus one PROJECT card per project with >=1 live direct agent, rolled up by `bucketForRollup(worktreeRolledUpStatus(directAgents), null)` (never PR created, no PR chip). Worktree bucket = `bucketForRollup(worktreeRolledUpStatus(filtered agents), worktreePrStatus(...))`, so the same precedence as everywhere else (done/exited -> finished, working/spawning -> working, open/merged PR -> pr, then needs-you, idle). Agents are filtered in this order: archived -> superseded -> drafts -> terminals -> hidden projects (then the project filter); a worktree/project with no agent left produces no card. The PR chip shows once per worktree card whenever the branch-guarded PR is set, in any bucket (informational, never recolours) |
| Worktree card agent rows | `WorktreeCard.tsx` | One row per agent (3 shown, then "N more agents"): `StatusDot` with `pr = null`, i.e. lifecycle only; the card's PR rides on the footer chip, never on a row dot. Row word is the last tool for a working Rich Chat agent, else Needs you / Idle / Starting / Done / Exited. Rows are ordered needs-you, working, then newest; the order never affects colour or bucket |
| Collapsed worktree card head dot | `WorktreeCard.tsx` (`<StatusDot status={card.rolled} pr={card.pr} />`, rendered only while the card is collapsed) | The one dot on a collapsed card: `card.rolled` = `worktreeRolledUpStatus(filtered agents, sessionStates)` (live state first) and `card.pr` = `worktreePrStatus(...)` (isMain, branch-guarded), resolved through `resolveStatusClass` with the usual precedence (`working` beats PR, PR beats `waiting_for_human`). Project cards have no head dot. Expanded cards show no head dot (the agent rows carry lifecycle only) |
| Project overview Direct agents section | `DirectAgentsSection.tsx` | Same roll-up (`worktreeRolledUpStatus(directAgents)` with `pr = null`), no bucket of its own; sits above the Worktrees \| Agents toggle and is absent when there is no live direct agent |
| Project overview rows | `ProjectHomeTab.tsx` | Worktrees mode uses `WorktreeDashboardBody` (`includeProjectCards: false`); Agents mode uses `AgentsDashboardBody` (`worktreeOnly: true` — direct sessions stay in `DirectAgentsSection`, never repeated) |
| Canvas tile border | `WorkspaceCanvas.tsx` | gated on the `showAgentStatusBorders` setting (default off; Settings > Appearance); per-session (`sessionStatus(session.state)` + a per-tile branch-guarded `session.pr`), not rolled up |
| Agent pane border | `AgentPaneSlot.tsx` | single session, so no rollup |
| VCS panel PR pill | `workspace.css` `.vcs-pr--*` | must use the same `--pr-*` tokens |
| Card band PR chip (list and kanban, worktree cards only; never on direct agents) | `PrChip.tsx` (icon + `#number`; state in icon, tint and aria-label) via `SessionChip.tsx` | `worktreePrStatus()` (isMain, branch-guarded); all states incl. `draft`/`closed`; informational only — never changes dot colour or bucket; tinted by the same `--pr-*` tokens |

### Superseded sessions are excluded from rollups

- `worktreeRolledUpStatus` and the sidebar's `worktreeIsInactive` ("Hide done") ignore a session
  that is **superseded with its replacement present** (`supersededBy != null` AND that id exists in
  the list the rollup is given). Reset hides the old row everywhere, so it must not drive a
  worktree/project dot or block a worktree from being "inactive".
- One shared helper: `excludeSuperseded()` in `web-ui/src/lib/sessionVisibility.ts`, applied inside
  those two functions — callers of `worktreeRolledUpStatus`/`worktreeIsInactive` (sidebar,
  `CollapsedProjectRail`, canvas) need no per-site filter. **Hand-rolled rollups do:**
  `StorageSetting.isWorktreeDone` and its status dot call `excludeSuperseded` themselves.
- The lookup is per list given (per worktree / per project); equivalent to the sidebar's global
  lookup because reset never moves a session across worktrees/projects.
- A **dangling** `supersededBy` (replacement deleted) still counts — the row is visible again.
- `done` / `archived` semantics are unchanged; superseded rows are never `isMain` (reset
  broadcasts `isMain: false` on the old row), and `worktreePrStatus` also excludes them via
  `excludeSuperseded()` as a backstop, so the worktree PR colour/bucket follows the replacement.

## Terminal sessions have no idle/waiting state

Plain terminal sessions (`type === "terminal"`) are not agents, so the lifecycle poller does **no
idle detection** on them: no pane capture, no `working` ↔ `waiting_for_human` flapping, no
`session:state` events from it. A terminal is created `working` and stays `working` until the pane
dies (`exited`, still detected by the poller's tmux-liveness check) or the user marks it `done`.
A terminal an older daemon left at `waiting_for_human`/`idle` is repaired to `working` once.
Consequences: no surface shows a status dot for a *live* terminal (`SubagentRow` hides it for
terminal children; `WorkspaceCanvas` terminal tiles get a dot/border only once `exited`/`done`), the old "Waiting for your input" overlay in `TerminalPane` is gone for every tmux pane,
and a parent agent is no longer woken with "<terminal> is waiting for your reply".
`vst agent send <terminal>` returns right after sending instead of waiting to settle (a terminal
never reaches `idle`/`waiting_for_human`, and has no reply to print).

### tmux `exited` carries a recorded reason

No matrix, colour or bucket change: this only adds *why* a tmux session is `exited`. Agent tmux
sessions keep a dead pane (per-session `remain-on-exit`, never `-g`) when their command dies;
the lifecycle poller (still the only state writer) detects it via `pane_dead`, writes `exited`
with `reason` from the pane's exit status/signal (e.g. `killed by signal 15 (TERM)`), broadcasts
`session:state{reason}` and then kills the dead session. The reason is served as
`Session.stateReason` (only while `exited`) and shown in the Terminal banner ("Session exited.
(killed by signal 15 (TERM))"). A session whose tmux name simply vanished (pre-upgrade sessions,
a pane that died before the option was set, plain terminals) is still `exited` with no reason.

## Per-session vs per-worktree

- The **dot** is always per session.
- **Two dashboard groupings, one set of rules.** The grouping (Worktrees | Agents) is a
  server-owned UI preference; it only chooses which cards are drawn and has **no effect on any
  colour or bucket** — both groupings call the same `bucketForRollup`.
  - **Agents view: unchanged and per-session** (the bullets below describe it).
  - **Worktrees view: rolled up per worktree, rows per session.** A worktree card's status is
    `worktreeRolledUpStatus` over its filtered agents and its PR is `worktreePrStatus` (isMain,
    branch-guarded), then `bucketForRollup(rolled, pr)`. **"Working beats needs-you" is kept**: a
    worktree with one working and one waiting agent sits in Working, and says "N needs you" in the
    card footer and in the Needs-you header (`n, and m in other columns`) so the waiter is not
    hidden. Its rows stay per session (`StatusDot`, lifecycle only, `pr = null`).
  - **Finished only when every remaining agent is done/exited** (the rollup's rank order); one idle
    agent keeps the whole card in Idle. A project's live direct agents roll up into one project card
    (`bucketForRollup(worktreeRolledUpStatus(directAgents), null)`, `pr = null`).
- **The dashboard is per-session for LIFECYCLE, but per-worktree for PR** (Phase 6 amendment,
  2026-08-17; PR resolution corrected 2026-08-17 — BLOCKING-2). Every non-archived agent session
  (`type === "agent" && archivedAt == null`) gets its own card, bucketed by its own lifecycle
  status (`bucketForRollup`) — worktree-attached and direct alike. This replaces an earlier
  per-worktree rollup that picked one "winning" session's status for the whole worktree; that
  rollup shipped a real bug (`966b676`): one session's `waiting_for_human` (rank 8) hid a
  sibling's `working` (rank 6) for the entire worktree, patched at the time with a
  `hasLiveActivity` short-circuit. Both the rollup and the patch are gone from
  `DashboardPanel.tsx` — per-session cards make that class of bug structurally impossible, since
  each session always gets its own card in its own column.
  - **PR is a property of the BRANCH, not the session, and the daemon only ever writes it to
    ONE session.** `prPoller.ts` writes `SessionRecord.pr` exclusively to a worktree's `isMain`
    session — nothing else in the daemon ever writes it, so a sibling (non-main) session's own
    `.pr` field is always empty. The UI resolves the PR **per worktree** — `worktreePrStatus()`
    (`web-ui/src/lib/statusColor.ts`, not `worktreeStatus.ts`) reads the `isMain` session's `pr`
    and branch-guards it against the worktree's CURRENT branch (D20) — then fans that single
    resolved value out to every non-archived agent session card belonging to that worktree. This
    is "one write, N reads": the daemon never fans out the write itself (that would reintroduce
    write amplification), but every session card of a multi-agent worktree still shows the
    branch's PR colour/bucket. This is intentional duplication, not a bug (user decision, Phase 6
    amendment): a worktree is normally single-agent, so this only shows up in the rare multi-agent
    case, and every session showing the branch's real outcome is more truthful than picking a
    "winner" to hide behind.
  - A direct (worktree-less) session has no worktree to resolve a PR against, so it can **never**
    show a PR — its card is always lifecycle-only, regardless of what `session.pr` holds.
  - Archived sessions (`archivedAt != null`) produce no card at all.
  - **Which session holds `isMain` for a worktree can change at runtime** (main-session
    promotion — `DELETE /sessions/:id` on the main session promotes an eligible sibling to
    `isMain` before deleting the old main, `daemon/src/routes/sessions.ts`). This does not weaken
    the invariant above: at every instant exactly one session is `isMain` and `prPoller`/
    `worktreePrStatus()` still read/write only that one — promotion just means "that one" can be a
    different session than a moment ago. The promotion itself carries the old main's `pr` forward
    onto the promoted session in the same atomic step, so there is no gap where the worktree's PR
    colour blanks while waiting for the next poll tick.
- **The `pr` bucket only is rolled up per worktree, not per session** (dashboard-polish, 2026-09
  — `web-ui/src/lib/prWorktreeRollup.ts`, `rollupPrSessionsByWorktree()`). This is a narrow,
  deliberately-scoped exception to the per-session-cards rule above, not a reintroduction of the
  `966b676` bug it replaced:
  - `bucketForRollup` still runs first, per session, exactly as described above — a session whose
    lifecycle is `working`/`spawning` or `waiting_for_human` (or `done`/`exited`) never lands in
    the `pr` bucket regardless of its PR state, so it is never eligible to be grouped away. Only
    sessions `bucketForRollup` already placed in `pr` are given to the rollup.
  - The rollup then only **groups** those already-same-bucket sessions by worktree (one row
    instead of N duplicate rows for the same branch) — it does not pick a "winning" status across
    sessions that disagree on urgency, because by construction every session in one group agrees
    on being in the `pr` bucket.
  - The group's representative session (its `isMain`, falling back to the first) must be chosen
    from the **group's own sessions**, never from the worktree's full session list — a `working`
    sibling that isn't in this `pr` group (it has its own card in the `working` bucket) must never
    donate its status to this card. `DashboardWorktreePrItem` (`DashboardPanel.tsx`) and
    `renderWorktreePrRow` (`ProjectHomeTab.tsx`) both take the rollup's per-group `sessions`
    array for this, separately from whatever full session list they otherwise need (e.g.
    `setActiveWorktree`'s click handler still wants the worktree's complete session list).
  - The other four buckets (`working`/`needs-you`/`idle`/`finished`) are untouched — still one
    card per session, no rollup.
- **The sidebar's worktree rows roll up per worktree** (unchanged by Phase 6) — see
  `worktreeRolledUpStatus()` in `web-ui/src/lib/worktreeStatus.ts`, used by `LeftSidebar.tsx`'s
  worktree-row `<StatusDot>` sites. There, the rolled-up worktree PR colour comes from
  `worktreePrStatus()` (`web-ui/src/lib/statusColor.ts`), which reads the **`isMain`** session
  only, matching the session `prPoller` writes to (K9). The sidebar's *session* rows, by contrast,
  are both direct-session sites and are hardcoded to `pr={null}` — see the surface table above.
  - `WorkspaceCanvas.tsx`'s tile border and `AgentPaneSlot.tsx`'s pane border are per-session for
    LIFECYCLE (each reads its own `session.state`), but per-worktree for PR, same as the
    dashboard: both resolve the tile's/pane's worktree PR via `worktreePrStatus()` — never a
    sibling session's own `session.pr` directly — and branch-guard it against that worktree's
    current branch before applying it to the tile/pane border.
- **Who makes a worktree "working", and agents hidden below a subagent** (no colour, glyph or
  bucket change). The rolled-up worktree dot counts every agent in the worktree at any depth,
  while a Rich Chat pane's `SubagentRow` lists only its direct children — so a grandchild that is
  working could drive the dot while every visible row reads waiting. Two read-only aids explain
  the dot; neither is a second rollup:
  - **Tooltip:** `worktreeRolledUpStatusDetail()` (`worktreeStatus.ts`) is the one rollup loop —
    `worktreeRolledUpStatus()` is its `.status` — and also returns `driverIds`, the agents at the
    winning rank. `StatusDot`'s optional `detail` ("working: a, b +2", `workingDriversDetail()`)
    is appended to `title` and `aria-label` **only when the resolved class is `working`** (a PR
    colour can mask `waiting_for_human`, so waiting agents are never named on a PR dot). Sidebar
    worktree + pinned rows and the collapsed rail's flyout rows pass it. Desktop only (a `title`).
  - **"N working below" badge** in `SubagentRow`, next to a direct child whose subtree has working
    agents (`workingDescendants()`): same filter and scope as the dot (agents, `excludeSuperseded`
    semantics, same worktree / same project for direct sessions, `sessionStates[id] ?? state`,
    archived agents counted because the rollup counts them), reset chains followed like
    `ancestorIds` (one shared `predecessorChain` walk), cycle-guarded, at any depth (no cap — the
    dot has none either). It is a separate button that opens the most recently active working
    descendant; the child's own dot still shows the child's own lifecycle. This is the phone
    affordance.

## Testing without a daemon

Press **Ctrl+Shift+D** in the web UI for the dev state simulator
(`web-ui/src/components/dev/DevStatePanel.tsx`). It drives both axes and patches the client
stores directly, so no GitHub, no daemon writes, no restart. It sets `prBranch` to the session's
real worktree branch automatically — otherwise the branch guard filters the PR out and nothing
renders.

---

## Status indicators — `docs/STATUS-INDICATORS.md` is the source of truth, keep it in sync

**Canonical matrix:** [The matrix](#the-matrix) — every
lifecycle × PR combination, its dot colour, its glyph, and its dashboard bucket.

### The invariant

Session status is **two orthogonal axes**, never one enum:

| Axis | Field | Written by, exclusively |
|------|-------|------------------------|
| Lifecycle (is the agent busy?) | `session.lifecycle.state` | `rust/vst-lifecycle/src/lifecycle.rs`, 1s poll (tmux agents), and `reconcile_lifecycle_locked` (Rich Chat) |
| PR (what happened to the branch?) | `session.pr` | `rust/vst-lifecycle/src/pr_poller.rs`, event-driven with a 45 s fallback |

Each poller writes **only** its own field. They previously shared one `LifecycleState` slot
(`needs_review`) with three uncoordinated writers, which raced and silently destroyed the
"PR created" signal — that is why the axes are split. Do not add a cross-write, and do not
collapse them back into one enum.

### Rule: a status change is a two-file change

Touching **any** of these means updating `docs/STATUS-INDICATORS.md`'s matrix **in the same commit**:

- `web-ui/src/lib/statusColor.ts` — `resolveStatusClass` / `worktreePrStatus`
- `web-ui/src/lib/bucketForRollup.ts` — `bucketForRollup`
- `web-ui/src/components/layout/StatusDot.tsx` — glyphs
- `web-ui/src/styles/tokens.css` — `--status-*` / `--pr-*` tokens
- `LifecycleState` (`rust/vst-types`) or `PrStatus` — adding/removing a value
- `rust/vst-lifecycle/src/pr_poller.rs` — which PR states map to which `pr.state`

A PR that changes behaviour without changing the matrix should be sent back.

### What to watch for

- **JSON (Rich Chat) lifecycle is derived** by `reconcile_lifecycle_locked` (`json_agent_session/lifecycle.rs`)
  from drain · OOB window · `TaskRegistry::hold()`; the only writer is `write_lifecycle_locked`. Never add a
  second prompt-less writer; feed a new input into reconcile instead.
- **The stale sweeper only requests.** `rust/vst-daemon/src/stale/` finds agents `waiting_for_human` for >= 7 days;
  each lifecycle owner writes `idle(stale)` by compare-and-set (see `docs/STATUS-INDICATORS.md` § Stale demotion).
- **Colour and bucket deliberately disagree for `done`/`exited`** — the dot keeps the PR colour
  (blue/green) so you can see the branch landed, but the card stays in **Finished**, because
  `done` is an explicit manual user action. This is intentional; don't "fix" it into agreement.
- **`idle` buckets to its own Idle column, not Finished** — an idle session is open work, not done.
  Idle and `waiting_for_human` are separate dashboard columns (**Idle** vs **Needs you**), not one
  mixed "Waiting" column — mixing them read as a bug (idle sat under "Waiting" with a neutral dot
  and no red `!`). Both are shown by default; only Finished hides behind the toggle.
- **The dashboard is per-session for LIFECYCLE, per-worktree for PR** (Phase 6, PR resolution
  corrected by BLOCKING-2) — every non-archived agent session gets its own card, bucketed by its
  own lifecycle status. The daemon (`pr_poller.rs`) writes `session.pr` **only** to a worktree's
  `isMain` session — nothing else ever writes it — so PR colour/bucket is resolved once per
  worktree (`worktreePrStatus()`, off the `isMain` session, branch-guarded) and the UI fans that
  single value out to every non-archived agent session card of that worktree; the daemon never
  writes `pr` to more than one session (that would reintroduce write amplification — one write, N
  reads is the shape). The sidebar's worktree rows roll up per worktree via
  `worktreeRolledUpStatus()`/`worktreePrStatus()` (unchanged). The canvas tile border and agent
  pane border are per-session for lifecycle (each reads its own `session.state`) but per-worktree
  for PR, same as the dashboard (via `worktreePrStatus()`, branch-guarded against the tile's/pane's
  own worktree) — none of these surfaces ever read a sibling session's own `session.pr` directly.
  See `docs/STATUS-INDICATORS.md` § Per-session vs per-worktree.
- **`working` beats PR; PR beats `waiting_for_human`.** The second one is easy to get backwards:
  an agent idles at its prompt right after opening a PR, so if red won you would almost never
  see blue — which was the original bug's symptom all over again.
- **Never render a PR colour without checking `pr.prBranch === worktree.branch`.** The PR is a
  property of the branch, not the worktree; after a branch switch a stale PR must colour nothing.
- **`draft` and `closed` are informational only** — they never drive colour or bucket.
- **No bare hexes.** Status colours are per-theme tokens in `tokens.css`; a single hex fails
  light-mode contrast. Non-colour cues (`spawning` dashed, `exited` dimmed) must survive recolours.
- **Testing:** Ctrl+Shift+D opens the dev state simulator, which drives both axes with no daemon.
  Prefer it over injecting SQLite rows — a container restart kills tmux, the lifecycle poller
  then marks every session `exited`, and `exited` is terminal, so injected states never recover.

### Terminal dock and reaping

- **Exited plain terminals are deleted, agents are not.** `rust/vst-routes/src/terminal_reaper.rs` (started from
  `run.rs`) deletes a `type == Terminal` session once it is `exited` (boot sweep + `SessionState` events) via the
  normal `delete_session` path; exited *agents* stay resumable. The poller / `worktree_done` / `recover.rs` remain
  the only writers of the state. An open terminal dock always has ≥1 terminal: `TabsStrip` (keyed off
  `terminalDockVisible` — the dock's content stays mounted while hidden) creates one (`onlyIfNone`) when the dock is
  open and empty, and CLOSES the dock when it empties while open — never re-create in place, or an
  instantly-dying shell loops create → exit → reap → create. A hidden dock creates nothing.

---

## Session status in a pane — always `sessionStates[id] ?? session.state`, never `session.lifecycleState`

**Files:** `web-ui/src/components/layout/TerminalPane.tsx` · `ChatPane.tsx` · `LeftSidebar.tsx` · `DashboardPanel.tsx` · `SubagentRow.tsx` · `TabsStrip.tsx` · `useServerSync.ts`

### The invariant

A session's lifecycle status is readable from **two** places on the client, and they are not interchangeable:

- `useWorkspaceStore.sessionStates` holds the live value. `useServerSync.ts` updates it from `session:state`, `session:exited`, `session:resumed` and `session:error` with reason `gone`. A `gone` error during `not_started` or an error classified as transient leaves state alone. `syncSessionsFromApi` reseeds the map on reconnect.
- The same live handlers patch `Session.state` through `useServerStore.applySessionUpdated`. The initial REST fetch supplies `Session.lifecycleState`, which stays frozen for the rest of the page session.

Any pane/row that shows a status-dependent placeholder ("Starting…", a draft badge, a colored dot) must resolve state as **`sessionStates[id] ?? session.state`** — the live map first, the session record's `.state` as fallback for a session the map has no entry for yet (a session this client only just learned about). Never read `.lifecycleState` for anything live-updating; it is a one-shot initial value, not a status field.

This was violated three separate times in the same feature (the instant-draft-agent flow), each with a different symptom, before all three were normalized to the rule above:

1. `TerminalPane.tsx` read `sessionStates[id]` with **no fallback at all**. A freshly-promoted draft has no entry in that map yet, so `lifecycleState` was `undefined`, which made BOTH `mountTerminal` and `showSpawningOverlay` false — no xterm mounted, no "Starting…" either, just a silent empty box until a reload repopulated the map from REST.
2. `ChatPane.tsx`'s spawning guard read `session.lifecycleState` — frozen forever at `"drafting"`/`undefined` for any session created this page-session, so the guard could never fire; a Rich Chat agent showed its empty "Start chatting" view for the entire spawn window.
3. (Historical — fixed by deriving tabs from `useServerStore`.) `TabsStrip.tsx` kept its own REST-fetched `localSessions` copy (worktree-scoped tabs are NOT rendered off the global store) and its WS `session:updated` handler patched `name`/`channel`/`isMain`/etc but never `.state` — and there were no handlers at all for `session:state`/`session:exited`/`session:resumed`. A tab's "Draft" badge (`s.state === "drafting"`) stuck forever after Start, even though the session was long since running, until a hard refresh forced a fresh `listSessions()` fetch.

In all three cases the left sidebar (`LeftSidebar.tsx`, `DashboardPanel.tsx`, `SubagentRow.tsx`) showed the correct status the whole time — it has always used the `sessionStates[id] ?? s.state` resolution — which is the fastest way to tell "is this a live-state-resolution bug" apart from "is the session actually stuck": if the sidebar shows it correctly and a specific pane/row doesn't, suspect this pattern first.

### What to watch for

- **New status-driven UI:** resolve state via `sessionStates[id] ?? session.state`, matching the sidebar. Do not introduce a fourth divergent resolution.
- **A component with its OWN fetched copy of sessions** (avoid this; `TabsStrip.tsx` no longer has one) needs its OWN WS reconciliation for `.state`/`session:exited`/`session:resumed` — subscribing only to `session:updated` is not enough, since that event never carries `.state` at all (state changes have dedicated events).
- **`.lifecycleState` is not a live field.** Grep for `.lifecycleState` before adding a new read of it — every existing one is either the same intentional one-shot idempotency use `AgentPaneSlot.tsx` documents at its `session.state` comment, or a bug waiting to be found.
