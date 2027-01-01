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
- **Limits (tmux only):** a tmux approval prompt is detected for any harness with a Terminal detector
  (see `docs/AGENT-PERMISSIONS.md`) while the agent is on Ask; that sets `waiting_for_human(approval)`
  and is never demoted by the stale sweeper. For other harnesses and for agents on Auto-approve in
  Terminal, a pending approval/question is not detectable, so it can be demoted while blocked —
  that is the abandoned case, and demotion is reversible and visible as `idle`. Rich Chat has no such
  gap: a pending approval happens inside a running turn, so the stored state is not `waiting_for_human`
  and a loaded session fails the `!running` eligibility check.
- **tmux caveat:** opening/resizing the terminal can redraw the pane, change the hash and move
  `idle -> working -> waiting_for_human` with a fresh 7-day clock (same as today's flapping).
- No new values, colours or glyphs: the matrix below is unchanged.

## "Needs you" counts

Every count, badge and ordering that says "needs you" (Space and Vibe rows and rail tiles, project tiles,
Recent, the Space, Vibe, worktree and folder dashboards) asks `sessionNeedsYou()` / `needsYou()` in
`web-ui/src/lib/worktreeStatus.ts`: the session's status is `needs_approval` or `waiting_for_human`. Never
test `state === "waiting_for_human"` alone: a Rich Chat agent asking for approval stays `working` with
`pendingApprovals > 0`. Archived sessions are not counted. The daemon's `Vibe.needsYou` / `Space.needsYou`
fields still test the state alone and are not displayed.

A Recent entry covers several agents. It sorts first if any of them needs you, but its badge is the same
rollup as the tree row: a working agent keeps the spinner over another that only waits, and `needs_approval`
still wins. A Vibe entry is the exception: like its Vibe list row and rail tile, it shows "needs you" first.

## The matrix

Colour class resolved by `resolveStatusClass()` — `web-ui/src/lib/statusColor.ts`.
Badge resolved by `badgeFor()` — `web-ui/src/lib/statusBadge.ts`.
Bucket resolved by `bucketForRollup()` — `web-ui/src/lib/bucketForRollup.ts`.

Two presentations of the same class. **Badge** (`StatusBadge`): bottom-right of a leading icon, 2px cutout
in the surface behind it. **Dot** (`StatusDot`): surfaces with no leading icon.

| Lifecycle | PR | Badge | Dot | Home bucket |
|---|---|---|---|---|
| `needs_approval` *(derived: `pendingApprovals > 0` or `waiting_for_human(approval)`)* | any (`open`/`merged`/`draft`/`closed`/`none`) | 🔴 red disc `!` | 🔴 `!` | **Needs you** |
| `working` | `open` | 🟢 green hollow spinner | 🟢 spinner | **Working** |
| `working` | `merged` | 🟣 purple hollow spinner | 🟣 spinner | **Working** |
| `working` | `draft` / `closed` / `none` / unset | foreground hollow spinner | foreground spinner | **Working** |
| `not_started` | any | muted `◐` | neutral, dashed `◐` | **Working** |
| `waiting_for_human` | `open` | 🟢 green dot | 🟢 `●` | **PR** |
| `waiting_for_human` | `merged` | 🟣 purple disc with check | 🟣 `●` | **PR** |
| `waiting_for_human` | `draft` / `closed` / `none` / unset | 🔴 red disc `!` | 🔴 `!` | **Needs you** |
| `idle` | `open` | 🟢 green dot | 🟢 `●` | **PR** |
| `idle` | `merged` | 🟣 purple disc with check | 🟣 `●` | **PR** |
| `idle` | `draft` / `closed` / `none` / unset | nothing | nothing | **Idle** |
| `done` | `open` | `done` tag + 🟢 green dot | 🟢 `✓` | **Finished** |
| `done` | `merged` | `done` tag + 🟣 purple dot | 🟣 `✓` | **Finished** |
| `done` | `draft` / `closed` / `none` / unset | `done` tag only | neutral `✓` | **Finished** |
| `exited` | `open` | 🟢 green `×` | 🟢 `×` | **Finished** |
| `exited` | `merged` | 🟣 purple `×` | 🟣 `×` | **Finished** |
| `exited` | `draft` / `closed` / `none` / unset | muted `×` | neutral, dimmed `×` | **Finished** |
| `drafting` | any | none | — | *(not shown — configured in DraftComposer)* |

- Rail and other tiles (icon >= 28px) draw a 14px badge, and `!N` when more than one place needs you. Smaller icons draw 9px and never a count.
- The `done` tag is `<DoneTag />`, placed beside the name by the row; the badge on the icon only adds the PR dot.
- A working badge's PR tint is colour only: the class stays `working`, so precedence and bucket are unchanged.
- Reduced motion stops the spinner (both presentations).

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
2. needs_approval                   → "waiting_for_human"  🔴          (pendingApprovals > 0 or waiting_for_human(approval))
3. working                          → "working"            🟡
4. not_started | spawning           → neutral, dashed       ◐          (B2)
5. pr = merged   (branch-matched)   → "pr-merged"          🟣
6. pr = open     (branch-matched)   → "pr-open"            🟢
7. waiting_for_human                → "waiting_for_human"  🔴
8. idle                             → "idle"                neutral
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
2. needs_approval       → Needs you    (pendingApprovals > 0 or waiting_for_human(approval))
3. working | spawning   → Working
4. pr = open | merged   → PR
5. waiting_for_human    → Needs you
6. idle                 → Idle
7. otherwise            → Finished
```
- **Colour and bucket deliberately disagree for `done`/`exited`** (D21): the dot keeps the PR
  colour so you can see the branch landed, but the card stays in Finished, because `done` is an
  explicit manual user action meaning "I am finished with this". Do not "fix" this to agree.
- **Reversible `done` (`undone` and send-to-done):** `POST /sessions/:id/undone` resumes a `done`
  session with no message (`400 not_done` otherwise), bringing it back to a live state
  (`working` for tmux/terminal, `waiting_for_human(ready)` for Rich Chat) that the lifecycle
  poller agrees with. Human and CLI sends (`POST /sessions/:id/chat`, `POST /sessions/:id/send`)
  to a `done` session auto-resume it first and then deliver; scheduled messages and
  subagent-notify wakes never auto-resume a `done` session.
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
| `--on-status` (glyph on a badge disc) | `var(--fg-primary)` | `var(--fg-inverse)` |

`--status-working` no longer colours the badge or the dot spinner (both use `--fg-primary` / PR colours); it
still colours pane and tile borders and other working accents.

- Light `--fg-warning` (text colour for warnings, not a status dot) is `#92600a`.
- Per-theme is mandatory: a single hex fails light-mode contrast (dark-theme `#22c55e` on white ≈
  2.1:1 vs the ≥3:1 bar for non-text UI).
- Non-colour cues that must survive any recolour: `tile--spawning { border-style: dashed }`,
  `tile--exited { opacity: .9 }`.

## Where each surface reads from

| Surface | File | Notes |
|---|---|---|
| Sidebar rows | `LeftSidebar.tsx` (4 `<StatusDot>` sites) | worktree rows roll up per worktree; the sidebar's session rows are both direct-session sites, hardcoded to `pr={null}` — a direct session never has a worktree to show a PR for |
| Dashboard cards | `DashboardPanel.tsx`, `ProjectDashboard.tsx` (phones: `ProjectHomeTab.tsx`) → `WorktreeDashboardBody.tsx` | one list on Home and on the project dashboard (no Worktrees \| Agents switch): one card per worktree and one per live direct agent, mixed in the same buckets, drawn in the order Needs you, Working, PR created, Idle, Finished (`buckets.ts`). The project dashboard's "By type" groups the same cards as Direct agents and Worktrees instead (`groupBy`), with the same "Show finished" filter. The "Show direct agents" filter (checked by default, daemon-owned in the shared dashboard layout) is one flag for all of Home (`hideDirectAgentsOnHome`) and a separate flag per project dashboard (`hiddenDirectAgentProjects`); neither screen reads or writes the other's, and unchecked it drops every direct card from that screen. Direct cards wait for the layout doc (no flash), the checkbox is disabled offline and hidden when the daemon has no layout pref |
| Direct-agent card | `DirectAgentCard.tsx` → `DirectAgentCardView.tsx` (the `.acard` card: harness icon + stretched name link, then `direct` tag, `done` tag, account initials and time on the right, status badge on the harness icon, no chevron; project name on line two on Home only) | `StatusBadge` on the harness icon (`SessionHarnessIcon`, the session's harness, in a terminal frame unless it is Rich Chat), state via `sessionStates[id] ?? session.state`, PR always `null`. Bucket = `bucketForRollup(worktreeRolledUpStatus([agent]), null)`. The footer band is its own last tool call (Rich Chat only) and is informational: it never affects colour or bucket. While the agent needs approval the band reads "Needs approval" (plus the first request's preview in Rich Chat) on any channel |
| Dashboard worktree cards | `WorktreeDashboardBody.tsx`, `WorktreeCard.tsx`, model in `lib/worktreeCards.ts` | One card per worktree; the project name line shows on Home only. Bucket = `bucketForRollup(worktreeRolledUpStatus(filtered agents), worktreePrStatus(...))`, so the same precedence as everywhere else (done/exited -> finished, needs approval -> needs-you, working/spawning -> working, open/merged PR -> pr, then waiting_for_human -> needs-you, idle). Agents are filtered in this order: archived -> superseded -> drafts -> terminals -> hidden projects (then the project filter); a worktree with no agent left produces no card. There are no project cards |
| Worktree card agent rows | `WorktreeCard.tsx` | One row per agent (3 shown, then "N more agents"): `StatusDot` with `pr = null`, i.e. lifecycle only; the card's PR rides on the footer chip, never on a row dot. A row is harness icon with status badge, name, `done` tag, account initials (hidden for a healthy system login), time; no status or activity word is drawn. The word (Needs approval when the agent needs approval, else last tool for a working Rich Chat agent, else Needs you / Idle / Starting / Done / Exited) appears only in the row tooltip; a needs-approval row also draws a shield before the time. Rows are ordered needs-you, working, then newest; the order never affects colour or bucket |
| Dashboard card head badge | `WorktreeCard.tsx` (`<StatusBadge status={card.rolled} pr={card.pr}>` on the worktree icon) | On the card's leading worktree icon (kept visible on narrow cards while it has a badge), `done` tag after the title, collapsed or expanded. Same components on the Dashboard and the project screen. `card.rolled` = `worktreeRolledUpStatus(filtered agents, sessionStates)` (live state first) and `card.pr` = `worktreePrStatus(...)` (isMain, branch-guarded), resolved through `resolveStatusClass` with the usual precedence (needs approval beats `working`, `working` beats PR, PR beats `waiting_for_human`). An expanded card's agent rows still carry lifecycle only |
| Project map: agent tiles | `map/render/MapStop.tsx` | `StatusBadge` on the harness icon with the branch's PR, except an agent that needs you: `pr = null`, so it shows the alert (and the red tile). The branch line and chip carry the PR |
| Project map: "N need you" list | `map/NeedYouMenu.tsx` | `StatusBadge` on the harness icon, `pr = null` (the dashboard agent-row rule); the PR is on the worktree heading's chip |
| Canvas tile border | `WorkspaceCanvas.tsx` | gated on the `showAgentStatusBorders` setting (default off; Settings > Appearance); per-session (`sessionStatus(session.state)` + a per-tile branch-guarded `session.pr`), not rolled up |
| Agent link chips in Rich Chat | `links/EntityIcon.tsx` (`EntityChipIcon`) | `StatusBadge` on the harness icon, state and PR from `useSessionStatus`; single session, no rollup. `done` without a PR draws nothing (no `DoneTag`: the chip sits in a sentence). Worktree and project chips carry no status |
| Agent pane border | `AgentPaneSlot.tsx` | single session, so no rollup |
| VCS panel PR pill | `workspace.css` `.vcs-pr--*` | must use the same `--pr-*` tokens |
| Card activity band + PR chip (list and kanban) | `ActivityBand.tsx`, `PrChip.tsx` (icon + `#number`; state in icon, tint and aria-label) | Bottom band of a card: a worktree shows its main agent's last tool call, a direct agent its own (Rich Chat only). The PR chip sits at the right end of a worktree card's band, never on a direct agent; no activity and no PR means no band. A pending approval replaces the tool call with "Needs approval" and shows the band even for a Terminal agent. `worktreePrStatus()` (isMain, branch-guarded); all states incl. `draft`/`closed`; informational only — never changes dot colour or bucket; tinted by the same `--pr-*` tokens |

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
`Session.stateReason` (while `exited`, and also while `waiting_for_human`, e.g. the approval reason) and shown in the Terminal banner ("Session exited.
(killed by signal 15 (TERM))"). A session whose tmux name simply vanished (pre-upgrade sessions,
a pane that died before the option was set, plain terminals) is still `exited` with no reason.

## Per-session vs per-worktree

- The **dot** is always per session.
- **Dashboard cards: rolled up per worktree, rows per session.** A worktree card's status is
  `worktreeRolledUpStatus` over its filtered agents and its PR is `worktreePrStatus` (isMain,
  branch-guarded), then `bucketForRollup(rolled, pr)`. **"Working beats needs-you" is kept**: a
  worktree with one working and one waiting agent sits in Working, and says "N needs you" on the
  card and in the Needs-you header so the waiter is not hidden. Its rows stay per session
  (`StatusDot`, lifecycle only, `pr = null`). **Finished only when every remaining agent is
  done/exited** (the rollup's rank order); one idle agent keeps the whole card in Idle.
- **A direct agent is its own card**, bucketed by its own lifecycle with `pr = null`, in the same
  groups as the worktree cards.
- **PR is a property of the BRANCH, not the session, and the daemon only ever writes it to ONE
  session** (the worktree's `isMain` session). The UI resolves it per worktree with
  `worktreePrStatus()` (`web-ui/src/lib/statusColor.ts`), branch-guarded against the worktree's
  CURRENT branch (D20). Main-session promotion carries the old main's `pr` onto the promoted
  session in the same atomic step, so the PR colour does not blank until the next poll.
  - A direct (worktree-less) session has no worktree to resolve a PR against, so it can **never**
    show a PR, regardless of what `session.pr` holds.
  - Archived sessions (`archivedAt != null`) produce no card at all.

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
  - **"N working below" text** in `SubagentRow`, on a direct child (its chip shows "· N working" with that
    title; its row in the subagent list, `KidRow`, spells it out)
    whose subtree has working agents (`workingDescendants()`): same filter and scope as the dot
    (agents, `excludeSuperseded` semantics, same worktree / same project for direct sessions,
    `sessionStates[id] ?? state`, archived agents counted because the rollup counts them), reset
    chains followed like `ancestorIds` (one shared `predecessorChain` walk), cycle-guarded, at any
    depth (no cap — the dot has none either). It is plain text, and the chip or row still opens the child
    itself; the child's own dot still shows the child's own lifecycle. This is the phone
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

### Unread indicator

- **Rule:** `Boolean(lastTurnEndedAt && (!lastViewedAt || lastTurnEndedAt > lastViewedAt))`
  (heavier title weight, same on phone and web — never a status colour or dot).
- **Writers:** `lastTurnEndedAt` is written only by `vst-activity::ActivitySink::turn_ended` (bypasses the
  5 s activity throttle). **Failed Rich Chat turns also stamp `lastTurnEndedAt`**, because a failed turn
  needs a look and unread is the right signal. `lastViewedAt` is advanced monotonically only by
  `POST /api/sessions/:id/viewed` (`session:viewed`).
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
