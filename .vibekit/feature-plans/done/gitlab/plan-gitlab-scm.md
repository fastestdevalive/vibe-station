<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: GitLab SCM (master)

> `vst-scm` multi-forge layer + GitLab MR fetch + one `ScmProvider` trait so lifecycle polls by `ScmRepo.provider` instead of forge-specific passes.

> **Updated 2026-12-08 (follow-up review on PR #296, head 78f5c79c):** the originally-planned `ScmPollAdapter`/`poll_adapter.rs` design was NOT built. What shipped is a `ScmProvider::poll` trait (`rust/vst-scm/src/provider.rs`) with one provider struct per forge (`github/provider.rs`, `gitlab/provider.rs`) owning its account cache, credential resolution and 401 handling; `Multi` holds trait objects and the poller loops `Multi::providers()`, polling providers concurrently against one shared deadline. The ad-hoc route calls the SAME `poll()` entry (it is not on a separate `fetch_batch` path). Sections below that name `ScmPollAdapter`, `poll_adapter.rs`, `provider_keys()` or adapter test-builders describe the superseded design — this banner is the correction of record.

**Issue:** gitlab-scm
**Branch:** `feat/gitlab-scm`
**Status:** Done, with a follow-up review round on PR #296 (head `78f5c79c`) — its fixes are in the current head; 'final review CLEAN' referred to the old fork history, not PR #296
**PRD:** `.vibekit/feature-plans/done/gitlab/prd-gitlab-scm.md`

**Reference files:**
- SCM provider trait: `rust/vst-scm/src/provider.rs` (`ScmProvider::poll`)
- Multi dispatch: `rust/vst-scm/src/multi.rs` (`Multi::providers()` / `provider(kind)`)
- GitLab: `rust/vst-scm/src/gitlab/{auth,fetch,remote,provider,probe}.rs`
- Poller: `rust/vst-lifecycle/src/pr_poller.rs`
- Worktree PR route: `rust/vst-routes/src/worktrees.rs:2334`
- Doctor: `rust/vst-daemon/src/doctor.rs:607`
- Sandbox tokens: `docker-compose.dev.yml:106`, `scripts/sync-forge-tokens-to-env.sh`
- Verify: Rust/Vitest suites (see § Verify below)
- UI: `web-ui/src/components/vcs/VcsPrSlot.tsx`

---

## Problem & Concept

- Poller had parallel `run_github_pass` / `run_gitlab_pass` — duplicate account resolve, apply paths, and test seams.
- Forge logic belongs in `vst-scm`; lifecycle only classifies remotes, builds `(ScmRepo, branch)` queries, applies outcomes.
- Success: one loop over `Multi::providers()` → `provider.poll(queries, deadline)` → `apply_merged_scm` (providers polled concurrently).

## Out of Scope

- GHE / custom GitHub hosts (unchanged `unsupported`).
- GitLab push / glab OAuth boot in sandbox image (env-token first — plan-06).
- (Superseded) the route was once planned to stay on a separate `fetch_batch`; as built it shares `ScmProvider::poll` with the poller.

## Sub-plans

| NN | Slug | Focus | Status |
|----|------|-------|--------|
| root | _(this file)_ | Master scope + adapter architecture | done |
| 05 | `05-auth-hardening` | Env token probe, glab fallback, doctor parity | done |
| 06 | `06-sandbox-forge-parity` | Compose token forward, no baked `glab`, entrypoint | done |
| 08 | `08-doctor-forge-warn` | Sibling forge Doctor Error → Warn when one auth ok | done |
| 07 | `07-scm-poll-adapter` | Unified provider polling (built as `ScmProvider::poll`, not the named adapter) | **done** |

---

## Requirements

| # | Requirement |
|---|-------------|
| 1 | `ScmProvider::poll(queries, deadline) -> PollBatchOutcome` (one impl per forge) is the sole poller AND route fetch entry |
| 2 | GitHub 401 re-list + per-account parallel fetch live in `github/provider.rs`; GitLab 401 invalidates its account cache in `gitlab/provider.rs` |
| 3 | GitLab path: account cache → `gitlab::fetch::fetch_batch_at` (bounded concurrency 8, per-request deadline; no double account resolve in poller) |
| 4 | Poller applies `ScmQueryKey` map via one `apply_merged_scm` (drops `apply_merged_legacy`) |
| 5 | Test seams live on the providers (`GithubProvider::with_fetcher/with_account_source/with_account_cache`); tests inject `GitLabConfig { api_base, env_token, .. }` — no process-env mutation |
| 6 | `Multi::providers()` drives poller loop order |
| 7 | Sandbox: host `.env` supplies forge tokens; `sync-forge-tokens-to-env.sh` regenerates from `gh`/`glab` |
| 8 | E2E verify accepts `gitlab-auth` ok without `gitlab-cli` ok when env-token path active |
| 9 | `relax_forge_checks_when_any_auth_ok`: sibling forge `Error` → `Warn` when either auth is ok |

---

## Change Map

```
rust/vst-scm/src/
  provider.rs              + ScmProvider trait (poll/classify/kind)
  multi.rs                 ~ providers()/provider(kind)
  github/provider.rs       + accounts cache, parallel fetch, 401 re-list
  gitlab/                  + probe, fetch, auth, provider, remote, map
rust/vst-lifecycle/src/
  pr_poller.rs             ~ provider loop only; remove forge branches
scripts/
  sync-forge-tokens-to-env.sh  + host token → .env (gh/glab commands only)
```

| Today | After |
|-------|-------|
| `run_github_pass` + `run_gitlab_pass` in lifecycle | Single concurrent loop over `Multi::providers()` |
| GitHub fetch/401 logic in `pr_poller.rs` | Same behaviour in `vst-scm::github::provider` |
| GitHub legacy `(owner/repo, branch)` apply path | GitHub outcomes remapped to `ScmQueryKey` before apply |
| Sandbox MR status fails when host has no exported tokens | `.env` + compose forward tokens at `up` time |

---

## Architecture — poll adapter (Decision 7)

### Invocation pattern

| Step | Owner | Action |
|------|-------|--------|
| 1 | `pr_poller.rs` | `collect_targets` → probe/cache `RemoteClass` per project |
| 2 | `pr_poller.rs` | `provider_targets(remotes, provider_key)` filter by `ScmRepo.provider` |
| 3 | `pr_poller.rs` | `build_scm_queries` → `Vec<(ScmRepo, branch)>` |
| 4 | `ScmPollAdapter` | `poll_provider(key, queries, deadline)` |
| 5 | `pr_poller.rs` | `apply_merged_scm` or `apply_credentials_outcome` |

### Adapter internals

| `provider_key` | Credentials | Fetch | Merge key |
|----------------|-------------|-------|-----------|
| `github` | `GithubAccountCache` + injectable source | Per-account `GithubFetcher`; 401 re-list once per cooldown | `remap_github_merged` → `ScmQueryKey` |
| `gitlab` | `GitlabAccountCache` + injectable source | `gitlab::fetch::fetch_batch` | `ScmQueryKey` native |

```mermaid
sequenceDiagram
  participant P as pr_poller
  participant A as ScmPollAdapter
  participant M as Multi
  participant GH as github fetch
  participant GL as gitlab fetch

  P->>M: classify(remote_url) per project
  loop each provider_key
    P->>A: poll_provider(key, scm_queries, deadline)
    alt github
      A->>A: resolve_github_accounts
      A->>GH: fetch per account (+ 401 relist)
      A->>A: remap_github_merged
    else gitlab
      A->>A: resolve_gitlab_accounts
      A->>GL: fetch_batch
    end
    A-->>P: PollBatchOutcome::Merged | NoCredentials | Transient
    P->>P: apply_merged_scm / apply_credentials_outcome
  end
```

### Public types (`vst-scm::poll_adapter`)

| Type | Role |
|------|------|
| `ScmPollAdapter` | Holds `Multi`, both account caches, GitHub fetcher, 401 relist mutex |
| `PollBatchOutcome` | `Merged(Merged)` \| `NoCredentials` \| `Transient` |
| `GithubFetcher` | Test seam — replaces GraphQL batch |
| `GithubAccountSource` / `GitlabAccountSource` | Test seams for credential resolution |

---

## Research

- `rust/vst-lifecycle/src/pr_poller.rs` — concurrent loop over `self.scm.providers()`
- `rust/vst-scm/src/provider.rs` — `ScmProvider` trait (`poll` + `classify`); GitHub impl `github/provider.rs`, GitLab impl `gitlab/provider.rs`
- `rust/vst-routes/src/worktrees.rs` — ad-hoc PR calls the same `provider.poll(...)` as the poller
- `docker-compose.dev.yml:106` — `GITHUB_TOKEN` / `GITLAB_TOKEN` interpolation from host env
- Poller test count is whatever `cargo test -p vst-lifecycle --test pr_poller` reports at the current head; the earlier '34 pass' figure described the old fork history (see SDLC state note) and is not evidence for PR #296

---

## Verify

| Check | Command / artifact | Status |
|-------|-------------------|--------|
| Rust GitLab unit/integration | `cargo test -p vst-scm --test gitlab_*` | [x] |
| Poller GitLab mock | `cargo test -p vst-lifecycle --test pr_poller gitlab` | [x] |
| Doctor GitLab | `cargo test -p vst-daemon --test doctor_gitlab` | [x] |
| Worktree PR route | `cargo test -p vst-routes --test worktree_pr_route pr_returns_gitlab` | [x] |
| VcsPrSlot UI | `npm test -- VcsPrSlot` (vitest) | [x] |
| Sandbox tokens | `.env` via `scripts/sync-forge-tokens-to-env.sh` + sandbox recreate | [x] |
| Screenshots | `.vibekit/feature-plans/done/gitlab/screenshots/verify-report.json` | [ ] — artifact not tracked in this branch; not evidence for PR #296 |
| Manual (user) | Dev container + local host — doctor forge warn, MR poll, sandbox tokens | [x] |

---

## Master checklist

- [x] **M1** `vst-scm` GitLab module (auth, fetch, remote, provider)
- [x] **M2** Doctor `gitlab-cli` + `gitlab-auth`
- [x] **M3** Worktree `GET .../pr` GitLab path
- [x] **M4** UI `VcsPrSlot` GitLab copy
- [x] **M5** Auth hardening (env probe → glab fallback) — sub-plan 05
- [x] **M6** Sandbox forge parity (env tokens, no image `glab`) — sub-plan 06
- [x] **M7** Unified provider polling — sub-plan 07 (built as `ScmProvider::poll`; the `ScmPollAdapter` name was not used)
- [x] **M8** Commit + PR — upstream PR #296 (`parth/review-gitlab-scm` → `feat/gitlab-scm-only` on the fork); `f2c206a9`/PR #3 are the earlier fork history, not ancestors of PR #296
- [x] **M9** Doctor sibling forge checks → Warning when one SCM auth ok (`doctor.rs`)