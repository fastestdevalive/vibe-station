# Agent self-naming — assessment & direction

## Problem

Today `vst-git/src/naming.rs::slugify_prompt` scores prompt words and keeps the top 3–5. It runs on create
(`sessions.rs:1402`, `worktree_service.rs:27`, `projects.rs`) and on every draft edit (`sessions.rs:2134/2198`).
It's a word filter: it can't tell what the task actually is. So two prompts that share a preamble get the same
name (the branch then gets a `-2` suffix, and session names aren't deduped at all), and boilerplate-heavy
prompts produce names that mean nothing.

## How competitors do it (`~/code/fastestdevalive/vibe-station-competition`)

| App | Mechanism | Renames branch? | All harnesses? |
|---|---|---|---|
| **supermux** | **Agent names itself.** The system header says "on your FIRST substantive turn, call `rename_session`, once; subagents never". MCP tool; duplicates rejected (`session-manager/naming.ts`) | No (`mux/<slug>` chosen up front) | Yes, because it's in the shared header |
| **orca** | Random placeholder name, then on first work a side LLM call (default `claude --model …`) on prompt + first reply | Yes: `git branch -m` + folder, only while still the placeholder and no upstream | Any hook-emitting agent; the namer itself is one CLI |
| **monocode** | Prompt-line placeholder, then a side LLM call after the first message (haiku / gpt-mini): "3–8 words, recognisable weeks later, don't truncate the user's message" | Yes, temp `mc/<token>` → `git branch -m` | Titles yes; branch names only claude/codex |
| **opencode / Claude Code** | The harness's own small-model title call after the first prompt | No | Own harness only |
| **emdash** | Slug of the issue title or random words; chat title taken from ACP `SessionSummary.title` | No | ACP agents |
| agent-orchestrator, multica, claudecodeui, nodeterm | Prompt's first line, issue title, or the CLI's own title; nodeterm has a manual "Name with AI" button | No (nodeterm: manual) | — |

What I take from this:
1. The ones that name well all use a model, not a word heuristic.
2. Only supermux is harness-agnostic for free: it reuses the prompt channel every harness already has.
3. Branch renames are always guarded: only a placeholder branch, and never one that has an upstream.

## Direction: the agent names itself through `vst` (supermux model, our CLI)

Every harness we ship already receives the shared L1 prompt (`agent-system-prompt.md`): claude via
`--append-system-prompt`, codex via `developer_instructions`, opencode via `instructions`, cursor/agy/pi/omp
via the prompt file. A shell command works in both Terminal and Rich Chat. So one prompt paragraph plus one CLI
verb covers all 7 harnesses, with no extra model, credentials or cost.

- **Keep the heuristic as the instant placeholder** (name_source `auto`), so the sidebar is never blank while
  the agent is still reading.
- **New verb `vst name "<3–6 word title>"`** (defaults to `$VST_SESSION`) → `POST /api/sessions/:id/self-name`.
  The daemon decides what changes; the agent doesn't:
  - The session name always changes, but only while `name_source == auto`. It becomes a new value, `agent`.
  - The worktree's display name changes too, when the session is the worktree's main agent and the worktree
    name was never set by the user. This needs a new persisted `WorktreeRecord.name_source`
    (`Option`, serde default), mirrored in `api/types.ts`.
  - Never: a user-set name, a subagent (`parent_session_id` set), or a second call (it's a no-op that returns
    the current name).
  - Clean the title and cap it at 60 chars. Dedupe within the project (`-2` …) so siblings can't collide.
- **Prompt paragraph, injected by `prompt_builder` only while the session's name is still `auto`** (resumes and
  user-named sessions never see it): "Once you understand the task, before your first edit, run
  `vst name "<short title>"` naming *what* is being done (e.g. "Fix draft tab badge"), not the prompt's opening
  words. Run it once. Skip it if you are a subagent."
- **Branch rename is phase 2, opt-in.** Do `git branch -m` only when the branch is still the auto slug, has no
  upstream and no commits ahead of the base. Renaming under a running agent changes what its Context says, so
  make it a setting and test it before turning it on by default.
- **Fallback:** if an agent ignores the instruction, the placeholder stays. That's today's behaviour, so nothing
  gets worse.

## Proving "works across all harnesses"

Run a dev-sandbox matrix (claude, codex, cursor, opencode, omp, agy, pi × Terminal/Rich Chat): create a worktree
from two prompts with the same first paragraph, then assert both sessions reach `name_source = agent` with
different names within the first turn. Record the per-harness compliance rate. A harness that won't comply
reliably gets a stronger, plugin-specific nudge, not a separate code path.

## Rejected

- **A side LLM call** (orca/monocode/opencode): needs a model and an account per harness, adds cost and latency,
  and agy/pi/omp have no obvious cheap headless mode. Note: an agent that has read the repo names better than a
  call that only sees the prompt.
- **Tuning the heuristic further:** it can't fix the shared-preamble case.
