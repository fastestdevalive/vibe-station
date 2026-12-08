<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# PRD: GitLab SCM — MR status parity with GitHub

> Multi-forge PR/MR status for vibe-station: classify each project's `origin` as GitHub or GitLab, poll forge APIs on a shared schedule, surface MR/PR state in Doctor, VCS panel, and session `pr` field — without duplicating poller logic per forge.

**Status:** Done
**Technical plan:** `.vibekit/feature-plans/done/gitlab/plan-gitlab-scm.md`
**Branch:** `feat/gitlab-scm` (original); PR #296 head is `parth/review-gitlab-scm` / `feat/gitlab-scm-only`

---

## Problem

- PR status is GitHub-only today — GitLab projects show nothing or misleading errors.
- Users run vibe-station against mixed forges (GitHub + GitLab) in one daemon.
- Credential setup must mirror GitHub: env tokens in sandboxes, optional CLI (`gh` / `glab`) on host.

## Goals

- GitLab.com (and self-managed via config) remotes resolve to MR status the same UX shape as GitHub PRs.
- Doctor shows `gitlab-cli` + `gitlab-auth` feature checks alongside GitHub.
- One poller pass covers all main sessions; routing is by remote `provider`, not hard-coded GitHub branches.
- Ad-hoc `GET /worktrees/:id/pr` and the poller share the same `vst-scm` forge layer.

## Non-goals

- GitHub Enterprise Server (GHE) — still `unsupported` remote class.
- Git push / `git credential` integration for GitLab (read-only MR status only).
- Self-hosted GitLab beyond env-configured API base (S12+).

---

## Requirements

### 1. Remote & forge detection

| ID | Requirement |
|----|-------------|
| R1 | `git remote get-url origin` classifies into `github` / `gitlab` / `unsupported` / `transient`. |
| R2 | GitLab SSH/HTTPS URLs resolve `ScmRepo { provider, host, owner, name }`. |
| R3 | Unsupported forge hosts write permanent `unsupported` PR error — never `no_credentials`. |

### 2. Credentials

| ID | Requirement |
|----|-------------|
| R4 | GitLab: `GITLAB_TOKEN` (optional `VST_GITLAB_TOKEN` override) → `glab` fallback; env tokens probe-validated. |
| R5 | GitHub: unchanged — `gh auth` + `GITHUB_TOKEN` (see `pr-status-gh-auth`). |
| R6 | Doctor `gitlab-auth` ok when env token probes valid OR glab returns a token. |
| R7 | Dev sandbox forwards host `GITHUB_TOKEN` / `GITLAB_TOKEN` via compose `.env` (no baked-in `glab` required for MR read). |
| R7a | Doctor: when **either** `github-auth` or `gitlab-auth` is ok, sibling forge Feature checks show **Warning** (not Missing) — only one SCM provider required. |

### 3. Polling & display

| ID | Requirement |
|----|-------------|
| R8 | Poller invokes **one forge adapter entry point per provider** (`github`, `gitlab`) — not separate `run_github_pass` / `run_gitlab_pass` in lifecycle. |
| R9 | Outcomes merge to `ScmQueryKey` maps; session `pr` writer is forge-agnostic. |
| R10 | VCS panel shows "Open MR #N on GitLab" copy for GitLab remotes (`VcsPrSlot`). |
| R11 | Transient forge API failure keeps last-known `pr`; `no_credentials` on clean zero-login resolution OR a definitively rejected (401) credential. |
| R12 | GitHub 401 re-list cooldown (5 min) stays in the SCM poll adapter — not in lifecycle. |

### 4. Verification

| ID | Requirement |
|----|-------------|
| R13 | Rust + Vitest GitLab coverage green (`vst-scm`, `pr_poller`, `doctor_gitlab`, `worktree_pr`, `VcsPrSlot`). |
| R14 | `scripts/sync-forge-tokens-to-env.sh` refreshes repo-root `.env` from host `gh` / `glab`. |

---

## User-visible behavior

| Surface | GitHub remote | GitLab remote |
|---------|---------------|---------------|
| Doctor | `github-cli`, `github-auth` (sibling forge → Warning if other auth ok) | `gitlab-cli`, `gitlab-auth` (same) |
| Session `pr` | PR number, url, state | MR number, url, state |
| VCS banner | "Open PR #N …" | "Open MR #N on GitLab" |
| No credentials | `no_credentials` error kind | same |
| Unsupported host | `unsupported` error kind | same |

---

## Architecture (product view)

```mermaid
flowchart TB
  subgraph Poller
    T[collect_targets] --> R[classify remotes per project]
    R --> L[for each provider in Multi, concurrently]
    L --> A[ScmProvider.poll]
    A --> W[apply_merged_scm → session.pr]
  end
  subgraph vst_scm
    A --> GH[github: accounts + per-account GraphQL]
    A --> GL[gitlab: accounts + REST batch]
    M[Multi.classify] --> R
  end
```