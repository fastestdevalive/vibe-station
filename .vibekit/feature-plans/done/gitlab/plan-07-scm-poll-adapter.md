<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: GitLab SCM — unified SCM poll adapter

> Replace `run_github_pass` / `run_gitlab_pass` with one provider entry point; lifecycle loops `Multi::providers()` only.

> **Updated 2026-12-08:** as built, there is no `ScmPollAdapter`/`poll_adapter.rs`. The entry point is the `ScmProvider::poll` trait method (`rust/vst-scm/src/provider.rs`), implemented per forge in `github/provider.rs` and `gitlab/provider.rs`; each provider owns its cache/recovery/test seams, and the poller polls providers concurrently against one shared deadline. Read every `ScmPollAdapter`/`poll_adapter`/`provider_keys()` mention below as that trait design.

**Issue:** gitlab-scm
**Branch:** `feat/gitlab-scm`
**Status:** Done
**PRD:** `.vibekit/feature-plans/done/gitlab/prd-gitlab-scm.md`
**Parent:** `.vibekit/feature-plans/done/gitlab/plan-gitlab-scm.md`

**Reference files:**
- Built: `rust/vst-scm/src/provider.rs` (trait) + per-forge `provider.rs` files
- Poller: `rust/vst-lifecycle/src/pr_poller.rs`
- Exports: `rust/vst-scm/src/lib.rs`
- Multi: `rust/vst-scm/src/multi.rs`

---

## Problem & Concept

- Generic flow already existed (classify → filter by provider → query → fetch → apply) but GitHub and GitLab were copy-pasted in lifecycle.
- GitHub-specific 401/per-account parallelism is still required — it moves to `vst-scm`, not deleted.

## Out of Scope

- (Superseded) the trait WAS extended: `ScmProvider::poll` is the entry point; no separate adapter type exists.
- (Superseded) the route uses the same `ScmProvider::poll` as the poller.

## Requirements

| # | Requirement |
|---|-------------|
| 1 | Add `ScmProvider::poll` with one impl per forge; builder methods on `GithubProvider`, `GitLabConfig` injection for GitLab |
| 2 | Export `PollBatchOutcome`, `GithubFetcher`, `GithubAccountSource` from `vst-scm` |
| 3 | `PrPollerHandle` owns `Arc<Multi>`; caches/fetcher live in the providers |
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

| Seam | Lives on |
|-------------------------|--------------|
| `with_fetcher` | `GithubProvider` |
| `with_account_source` | `GithubProvider` |
| `with_account_cache` | `GithubProvider` |
| GitLab config | `GitLabConfig { api_base, env_token, host_tokens, allowed_hosts }` |
| provider set | `Multi::with_providers` |

---

## Implementation Phases

### Phase 1 — `vst-scm` adapter

- [x] **1.1** Create the `ScmProvider::poll` impls (GitHub + GitLab paths)
- [x] **1.2** Add `Multi::providers()` / `provider(kind)`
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