<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: GitLab SCM (master)

> `vst-scm` multi-forge layer + GitLab MR fetch + unified `ScmPollAdapter` so lifecycle polls by `ScmRepo.provider` instead of forge-specific passes.

**Issue:** gitlab-scm
**Branch:** `feat/gitlab-scm`
**Status:** Done (final review CLEAN; user verified dev container + local)
**PRD:** `.vibekit/feature-plans/done/gitlab/prd-gitlab-scm.md`

**Reference files:**
- SCM poll adapter: `rust/vst-scm/src/poll_adapter.rs`
- Multi dispatch: `rust/vst-scm/src/multi.rs`, `rust/vst-scm/src/provider.rs`
- GitLab: `rust/vst-scm/src/gitlab/{auth,fetch,remote,provider,probe}.rs`
- Poller: `rust/vst-lifecycle/src/pr_poller.rs`
- Worktree PR route: `rust/vst-routes/src/worktrees.rs:2334`
- Doctor: `rust/vst-daemon/src/doctor.rs:607`
- Sandbox tokens: `docker-compose.dev.yml:106`, `scripts/sync-forge-tokens-to-env.sh`
- Verify: `scripts/verify-gitlab-release.sh`, `web-ui/scripts/verify-gitlab.mjs`
- UI: `web-ui/src/components/vcs/VcsPrSlot.tsx`

---

## Problem & Concept

- Poller had parallel `run_github_pass` / `run_gitlab_pass` — duplicate account resolve, apply paths, and test seams.
- Forge logic belongs in `vst-scm`; lifecycle only classifies remotes, builds `(ScmRepo, branch)` queries, applies outcomes.
- Success: one loop over `poll_adapter.provider_keys()` → `poll_provider` → `apply_merged_scm`.

## Out of Scope

- GHE / custom GitHub hosts (unchanged `unsupported`).
- GitLab push / glab OAuth boot in sandbox image (env-token first — plan-06).
- Poll adapter inside `GET /worktrees/:id/pr` (still uses `ScmProvider::fetch_batch` on `Multi`).

## Sub-plans

| NN | Slug | Focus | Status |
|----|------|-------|--------|
| root | _(this file)_ | Master scope + adapter architecture | done |
| 05 | `05-auth-hardening` | Env token probe, glab fallback, doctor parity | done |
| 06 | `06-sandbox-forge-parity` | Compose token forward, no baked `glab`, entrypoint | done |
| 08 | `08-doctor-forge-warn` | Sibling forge Doctor Error → Warn when one auth ok | done |
| 07 | `07-scm-poll-adapter` | `ScmPollAdapter`, poller slim-down | **done** |

---

## Requirements

| # | Requirement |
|---|-------------|
| 1 | `ScmPollAdapter::poll_provider(key, queries, deadline) -> PollBatchOutcome` is the sole poller fetch entry |
| 2 | GitHub 401 re-list + per-account parallel fetch live in `poll_adapter.rs` (moved from lifecycle) |
| 3 | GitLab path: account cache → `gitlab::fetch::fetch_batch` (no double account resolve in poller) |
| 4 | Poller applies `ScmQueryKey` map via one `apply_merged_scm` (drops `apply_merged_legacy`) |
| 5 | `PrPollerHandle` test seams delegate to adapter: `with_fetcher`, `with_account_source`, `with_account_cache` |
| 6 | `Multi::provider_keys()` drives poller loop order |
| 7 | Sandbox: host `.env` supplies forge tokens; `sync-forge-tokens-to-env.sh` regenerates from `gh`/`glab` |
| 8 | E2E verify accepts `gitlab-auth` ok without `gitlab-cli` ok when env-token path active |
| 9 | `relax_forge_checks_when_any_auth_ok`: sibling forge `Error` → `Warn` when either auth is ok |

---

## Change Map

```
rust/vst-scm/src/
  poll_adapter.rs          + unified poll adapter (new)
  multi.rs                 ~ provider_keys()
  lib.rs                   ~ export ScmPollAdapter
  gitlab/                  + probe, fetch, auth, provider (existing feature)
rust/vst-lifecycle/src/
  pr_poller.rs             ~ poll_adapter only; remove forge branches
scripts/
  sync-forge-tokens-to-env.sh  + host token → .env
  verify-gitlab-release.sh     ~ port 7190 default chain
web-ui/scripts/
  verify-gitlab.mjs        ~ gitlab-auth required; cli optional
```

| Today | After |
|-------|-------|
| `run_github_pass` + `run_gitlab_pass` in lifecycle | Single `for provider_key in adapter.provider_keys()` loop |
| GitHub fetch/401 logic in `pr_poller.rs` | Same behaviour in `vst-scm::poll_adapter` |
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

- `rust/vst-lifecycle/src/pr_poller.rs:493` — `for provider_key in self.poll_adapter.provider_keys()`
- `rust/vst-scm/src/poll_adapter.rs:139` — `poll_provider` dispatches `github` \| `gitlab`
- `rust/vst-scm/src/provider.rs:12` — `ScmProvider` trait (classify + `fetch_batch` for ad-hoc routes)
- `rust/vst-routes/src/worktrees.rs:2374` — ad-hoc PR still calls `provider.fetch_batch` directly
- `docker-compose.dev.yml:106` — `GITHUB_TOKEN` / `GITLAB_TOKEN` interpolation from host env
- Poller tests: 34 pass in `rust/vst-lifecycle/tests/pr_poller.rs` after adapter refactor

---

## Verify

| Check | Command / artifact | Status |
|-------|-------------------|--------|
| Rust GitLab unit/integration | `cargo test -p vst-scm --test gitlab_*` | [x] |
| Poller GitLab mock | `cargo test -p vst-lifecycle --test pr_poller gitlab` | [x] |
| Doctor GitLab | `cargo test -p vst-daemon --test doctor_gitlab` | [x] |
| Worktree PR route | `cargo test -p vst-routes --test worktree_pr_route pr_returns_gitlab` | [x] |
| Release gate | `VST_VERIFY_PORT=7190 ./scripts/verify-gitlab-release.sh` | [x] |
| Sandbox tokens | `.env` via `scripts/sync-forge-tokens-to-env.sh` + sandbox recreate | [x] |
| Screenshots | `.vibekit/feature-plans/done/gitlab/screenshots/verify-report.json` | [x] |
| Manual (user) | Dev container + local host — doctor forge warn, MR poll, sandbox tokens | [x] |

---

## Master checklist

- [x] **M1** `vst-scm` GitLab module (auth, fetch, remote, provider)
- [x] **M2** Doctor `gitlab-cli` + `gitlab-auth`
- [x] **M3** Worktree `GET .../pr` GitLab path
- [x] **M4** UI `VcsPrSlot` GitLab copy
- [x] **M5** Auth hardening (env probe → glab fallback) — sub-plan 05
- [x] **M6** Sandbox forge parity (env tokens, no image `glab`) — sub-plan 06
- [x] **M7** `ScmPollAdapter` — sub-plan 07
- [x] **M8** Commit + PR — `f2c206a9` on `feat/gitlab-scm`, [PR #3](https://github.com/parth-bst/vibe-station/pull/3)
- [x] **M9** Doctor sibling forge checks → Warning when one SCM auth ok (`doctor.rs`)