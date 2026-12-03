<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: GitLab SCM — unified SCM poll adapter

> Replace `run_github_pass` / `run_gitlab_pass` with `ScmPollAdapter::poll_provider`; lifecycle loops `Multi::provider_keys()` only.

**Issue:** gitlab-scm
**Branch:** `feat/gitlab-scm`
**Status:** Done
**PRD:** `.vibekit/feature-plans/done/gitlab/prd-gitlab-scm.md`
**Parent:** `.vibekit/feature-plans/done/gitlab/plan-gitlab-scm.md`

**Reference files:**
- New: `rust/vst-scm/src/poll_adapter.rs`
- Poller: `rust/vst-lifecycle/src/pr_poller.rs`
- Exports: `rust/vst-scm/src/lib.rs`
- Multi: `rust/vst-scm/src/multi.rs`

---

## Problem & Concept

- Generic flow already existed (classify → filter by provider → query → fetch → apply) but GitHub and GitLab were copy-pasted in lifecycle.
- GitHub-specific 401/per-account parallelism is still required — it moves to `vst-scm`, not deleted.

## Out of Scope

- Extending `ScmProvider` trait with `poll_provider` — adapter calls github/gitlab modules directly.
- Changing `GET /worktrees/:id/pr` to use `ScmPollAdapter` (still `fetch_batch`).

## Requirements

| # | Requirement |
|---|-------------|
| 1 | Add `ScmPollAdapter` with `poll_provider`, `from_env`, test builder methods |
| 2 | Export `PollBatchOutcome`, `GithubFetcher`, `GithubAccountSource` from `vst-scm` |
| 3 | `PrPollerHandle` owns `Arc<ScmPollAdapter>`; drop duplicate caches/fetcher fields |
| 4 | Remove `run_github_pass`, `run_gitlab_pass`, `fetch_per_account`, `apply_merged_legacy`, `build_queries` |
| 5 | Unify credential apply → `apply_credentials_outcome(provider, ...)` |
| 6 | All 34 `pr_poller` tests pass without behaviour regression |

---

## Change Map

```
rust/vst-scm/src/
  poll_adapter.rs     + ScmPollAdapter, PollBatchOutcome, default_* sources
  multi.rs            ~ provider_keys()
  lib.rs              ~ pub use poll_adapter::*
rust/vst-lifecycle/src/
  pr_poller.rs        ~ adapter loop; delegate with_* to adapter
```

| Before | After |
|--------|-------|
| Two async passes in lifecycle | One loop: `poll_adapter.poll_provider` |
| `Merged` legacy keys for GitHub apply | `ScmQueryKey` for all providers |
| 401 relist in `PrPollerHandle` | `ScmPollAdapter::take_relist_slot` |

---

## Design Details

### `PollBatchOutcome`

| Variant | Poller action |
|---------|---------------|
| `Merged(map)` | `apply_merged_scm(..., provider_key)` |
| `NoCredentials` | `apply_credentials_outcome(..., no_credentials=true)` |
| `Transient` | `apply_credentials_outcome(..., no_credentials=false)` → stale last-known |

### Test injection (unchanged ergonomics)

| `PrPollerHandle` method | Delegates to |
|-------------------------|--------------|
| `with_fetcher` | `adapter.with_github_fetcher` |
| `with_account_source` | `adapter.with_github_account_source` |
| `with_account_cache` | `adapter.with_github_account_cache` |
| `with_github_base` | `adapter.with_github_api_base` |
| `with_multi` | `adapter.with_multi` |

---

## Implementation Phases

### Phase 1 — `vst-scm` adapter

- [x] **1.1** Create `poll_adapter.rs` with GitHub + GitLab paths
- [x] **1.2** Add `Multi::provider_keys()`
- [x] **1.3** Export types from `lib.rs`

### Phase 2 — Lifecycle slim-down

- [x] **2.1** Replace forge passes with provider loop
- [x] **2.2** Wire `with_*` builders through adapter
- [x] **2.3** Remove dead helpers and imports

### Phase 3 — Verify

- [x] **3.T1** `cargo test -p vst-lifecycle --test pr_poller`
- [x] **3.T2** `cargo test -p vst-scm -p vst-routes -p vst-daemon` GitLab filters
- [x] **3.T3** Manual sandbox + local sign-off (no release shell gate)

---

## Verify

```bash
cd rust && cargo test -p vst-lifecycle --test pr_poller
cd rust && cargo test -p vst-scm --test gitlab_fetch --test gitlab_auth_probe
cd web-ui && npm test -- --run src/components/vcs/VcsPrSlot.test.tsx
```

- [x] All commands green (2026-11-28)