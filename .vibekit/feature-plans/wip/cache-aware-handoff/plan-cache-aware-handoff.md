# Plan — Cache-Aware Handoff + Quota Guard

- **Feature** `cache-aware-handoff`
- **Repository** `fastestdevalive/vibe-station`
- **Status** Locked decisions Q1–Q9. Milestone 1 Phase 0 approved and in progress.
- **Implementation branch** `feat/codex-handoff-telemetry`
- **State** [SDLC state](.sdlc-state.yaml)

## Requirements

| ID | Requirement |
| --- | --- |
| R1 | Preserve context across agent loops, human waits, overnight gaps, and quota exhaustion. |
| R2 | Freeze Layer 1 (system, deterministically ordered tools, optional handoff). Append rolling history as Layer 2 and current task, diff, and tests as Layer 3. Exclude timestamps and generated IDs from the stable prefix. No per-turn summarization. |
| R3 | Keep handoff summaries in SQLite only. Accept CLI stdin or fenced `handoff-json`; load summaries from SQLite for resume even if the original worktree is deleted. |
| R4 | Observe harness diagnostics and token usage. Detect rate limits, context exhaustion, usage exhaustion, predicted exhaustion, and project or session budget caps. At the hard threshold, request a handoff and stop new work. |
| R5 | Require a handoff on build → validate and validate → verify, with explicit human override. Support manual handoffs. |
| R6 | Give the agent 120 seconds to submit. Report validation errors for retries. On failure surface the last good summary as stale and use harness-native compaction where available. No fallback LLM. |
| R7 | Inject the starter prompt through harness config and a bundled handoff skill that describes submission, the reserve rule, exclusions, and a complete example. |
| R8 | Preview, Edit, Start, and Discard in a human-reviewed dialog. Save edits as new human-authored summaries. Discard dismisses the dialog. Surface ready, quota-blocked, and stale states in navigation and Dashboard. |
| R9 | Roll out Codex → Grok Build → Claude Code with per-project `cacheAwareHandoff.<harness>` flags, each off by default. |
| R10 | Version summaries at v1. Include goal, up to 10 decisions, path/status/diff stats, test outcomes, ordered to-dos, blockers, artifacts, do-not-redo items, and a token ledger snapshot. Keep summaries within 3–5k tokens. Exclude secrets, full logs, and full file contents. |

## Quota policy

| Context window | Reserve | Soft warning at or below | Hard trigger at or below |
| ---: | ---: | ---: | ---: |
| 200,000 | 10,000 | 20,000 | 10,000 |
| 256,000 | 12,800 | 25,600 | 12,800 |
| 500,000 | 25,000 | 50,000 | 25,000 |
| 1,000,000 | 50,000 | 100,000 | 50,000 |

- Reserve is `max(4000, ceil(0.05 × contextWindow))`.
- Soft threshold is the greater of twice the reserve and 10% of the window, or projected exhaustion within two turns.
- Hard signals include 429, usage exhaustion, context full, and budget cap. Budget caps cover input tokens, USD, and turns with reserve headroom in the cap's units.
- Codex diagnostics include usage-limit and `insufficient_quota` messages, 429/retry-limit messages, rate-limit messages, selected-model capacity, structured overload/503, and context-full errors. Compaction messages are separate observations.
- Treat provider cache TTLs as design targets. Harnesses own cache policy. Async resume relies on the saved summary.

## Change map

| Owner | Change |
| --- | --- |
| `rust/vst-types`, `rust/vst-store` | Add handoff, ledger, quota, and budget types and additive SQLite storage. Index handoffs by session and worktree. |
| `rust/vst-agents` | Keep harness-specific usage, quota, compaction, and starter-prompt behavior behind the plugin interface. |
| `rust/vst-daemon`, `rust/vst-routes` | Own request timeout, validation, phase gating, and delivery. Keep routes thin and emit events on change. |
| `rust/vst-cli` | Add `vst handoff submit --session <id> --json`, with payload read from stdin. |
| `web-ui/src` | Mirror wire contracts, add quota banner, handoff dialog, project budget editor, and sidebar/Dashboard indicators. |
| Agent assets | Bundle the handoff skill in the current Rust asset layout. Use `.vibekit/skills/handoff/SKILL.md` if that layout is present. |

## Implementation checklist

### 0 — Codex telemetry

- [ ] **0.1** Observe live Codex usage and typed diagnostics behind the project flag. Keep unavailable measurements unknown and drop diagnostic text from telemetry.
- [ ] **0.2** Record token use, cache counters, context occupancy, burn rate, and projected exhaustion where the harness reports enough data. Verify reserve arithmetic and classify compaction separately.
- [ ] **0.3** Test classifier positives and negatives, project isolation, storage, and live ingestion. Document trusted source coverage and gaps.
- [ ] **0.4** Run a one-week telemetry-only calibration with handoff requests, quota warnings, and stop-work actions disabled.

### 1 — Codex handoff and quota guard

- [ ] **1.1** Add SQLite summary, ledger, quota event, and budget cap contracts. Verify fresh and legacy DBs, row round trips, and idempotent submission.
- [ ] **1.2** Implement manual and quota-triggered requests, validation and retry, 120-second failure handling, native `/compact`, and stale fallback.
- [ ] **1.3** Implement phase gates, CLI and fenced submission, DB-backed resume into an existing or fresh worktree, and stable starter layers.
- [ ] **1.4** Add Rich Chat and terminal feedback, summary review and editing, settings, and Dashboard indicators. No auto-start.
- [ ] **1.5** Verify ready, stale, invalid, retry, timeout, deletion, and concurrent-submit paths. Manually prove same-worktree resume and preservation of do-not-redo work.

### 2 and 3 — Harness expansions

- [ ] **2.1** Add Grok Build telemetry, quota fixtures, native `/compact <focus>`, feature flag, and budget-cap/stale smoke test.
- [ ] **3.1** Add Claude Code telemetry, quota fixtures, native `/compact <focus>`, feature flag, and auto-compaction handoff smoke test.

## Verification and release

- Compare per-session cache hit rate, cost, handoff success/stale rate, native compact rate, redo rate, and time to resume.
- Keep diagnostic snippets bounded to 500 characters where a source can be sanitized. Prefer typed observations that carry no snippet.
- Document the existing SQLite backup procedure in README. No new backup or bulk hide/expiry system.
