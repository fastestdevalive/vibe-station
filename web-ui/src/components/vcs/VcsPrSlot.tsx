import { ExternalLink, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "lucide-react";
import { useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import type { FileScope, PrInfo, PrStatus } from "@/api/types";

/** Icon + label + modifier class for a PR's current status. */
function prStatus(pr: PrInfo): { Icon: typeof GitPullRequest; label: string; modifier: string } {
  if (pr.merged) return { Icon: GitMerge, label: "Merged", modifier: "merged" };
  if (pr.state === "closed") return { Icon: GitPullRequestClosed, label: "Closed", modifier: "closed" };
  if (pr.draft) return { Icon: GitPullRequestDraft, label: "Draft", modifier: "draft" };
  return { Icon: GitPullRequest, label: "Open", modifier: "open" };
}

/** The server is the source of truth for the forge; only a response with
 * no provider at all (older daemon) falls back to the MR URL shape. */
function forgeLabel(pr: PrInfo): "GitHub" | "GitLab" {
  if (pr.provider === "gitlab") return "GitLab";
  if (pr.provider === "github") return "GitHub";
  return pr.url.includes("/-/merge_requests/") ? "GitLab" : "GitHub";
}

/**
 * PR/MR banner shown above the commit list when the worktree's branch has a
 * pull/merge request (any state — open/draft/merged/closed). Renders
 * nothing while loading or when there's no PR/MR, so it never shows a
 * "no PR" placeholder — the commit list is the primary content.
 */
function PrBanner({ pr }: { pr: PrInfo }) {
  const { Icon, label, modifier } = prStatus(pr);
  const forge = forgeLabel(pr);
  const noun = forge === "GitLab" ? "MR" : "PR";
  return (
    <a
      className={`vcs-pr vcs-pr--${modifier}`}
      href={pr.url}
      target="_blank"
      rel="noreferrer noopener"
      title={`Open ${noun} #${pr.number} on ${forge}`}
    >
      <Icon size={14} aria-hidden className="vcs-pr__icon" />
      <span className="vcs-pr__title" title={pr.title}>
        {pr.title}
      </span>
      <span className="vcs-pr__number">#{pr.number}</span>
      <span className={`vcs-pr__badge vcs-pr__badge--${modifier}`}>{label}</span>
      {pr.author ? <span className="vcs-pr__author">by {pr.author}</span> : null}
      <ExternalLink size={12} aria-hidden className="vcs-pr__external" />
    </a>
  );
}

/**
 * The PR-status row's copy for a worktree with no PR banner.
 *
 * Distinct text per failure kind (Decision 3's states), and a stale marker
 * for a held last-known value: `staleSince` means the poller failed
 * transiently and kept the previous answer rather than blanking it.
 * Colours/buckets never change here — these rows are informational only.
 */
export function prStatusMessage(
  prStatus: PrStatus | null | undefined,
): { text: string; title?: string } | null {
  if (!prStatus) return null;
  const noun = prStatus.provider === "gitlab" ? "MR" : "PR";
  if (prStatus.staleSince) {
    return {
      text: `${noun} status may be stale — the last lookup failed`,
      title: `Last checked ${prStatus.checkedAt}`,
    };
  }
  switch (prStatus.errorKind) {
    case "no_credentials":
      if (prStatus.provider === "gitlab") {
        return {
          text: "No GitLab credentials — run glab auth login, or set VST_GITLAB_HOST_TOKENS for a self-managed host",
        };
      }
      if (prStatus.provider === "github") {
        return { text: "No GitHub credentials — run gh auth login" };
      }
      return { text: "No forge credentials — run gh auth login or glab auth login" };
    case "auth":
      return { text: "Forge token can't access this repo" };
    case "not_found":
      return { text: "Repo not visible to configured accounts" };
    case "transient":
      return { text: `${noun} lookup failed, retrying…` };
    case "unsupported":
      return { text: "Unsupported forge host — PR/MR status unavailable" };
    default:
      return null;
  }
}


interface VcsPrSlotProps {
  api: ApiInstance;
  worktreeId: string;
  /** The worktree's actual checked-out branch: banner identity is keyed to it. */
  branch?: string;
  scope: FileScope;
  /** PR status from the session store (branch-guarded); the message row's source when no PR is known. */
  prStatus?: PrStatus | null;
}

/**
 * The ONE-row PR slot above the commit list (board 3): the existing PR banner when the branch has a PR, else the
 * PR-status message row, else nothing. Fetches `GET .../pr` independently of the commit list, never delays it, and
 * never runs for project scope (no PR concept there). Board 7 (PR workflow) is out of scope.
 */
export function VcsPrSlot({ api, worktreeId, branch, scope, prStatus = null }: VcsPrSlotProps) {
  const isProject = scope === "project";
  const [pr, setPr] = useState<PrInfo | null>(null);
  // Clear when the worktree OR its actual branch changes — a failed
  // refresh retains the last known banner only for the same branch.
  useEffect(() => {
    setPr(null);
  }, [worktreeId, branch]);
  // Refetch when the poller pushes a newer checkedAt, so a branch switch
  // or a later poll finding an MR refreshes the banner instead of leaving
  // the mount-time result on screen.
  useEffect(() => {
    if (isProject) return;
    let live = true;
    // Best-effort: a resolved lookup replaces the banner (null = no PR);
    // a REJECTED lookup keeps the last known banner.
    api.getPr(worktreeId).then(
      (p) => {
        if (live) setPr(p);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [api, worktreeId, branch, isProject, prStatus?.checkedAt]);

  if (pr) return <PrBanner pr={pr} />;
  const message = prStatusMessage(prStatus);
  if (!message) return null;
  return (
    <div className="vcs-pr-error error-text" title={message.title}>
      {message.text}
    </div>
  );
}
