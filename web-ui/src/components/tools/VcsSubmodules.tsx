import { AlertTriangle, ArrowUp, ChevronRight, CircleDashed, Equal, GitCompare, Pencil, Pin, Plus } from "lucide-react";
import { Fragment } from "react";
import type { SubmoduleInfo } from "@/api/types";
import { splitOwnCommits } from "@/components/tools/VcsCommitRow";
import { VcsCommitRow } from "@/components/vcs/VcsCommitList";
import { describeSubmodule, type FlagIcon, type RangeIcon } from "@/components/vcs/submoduleRowModel";
import type { SubmoduleCommitState } from "@/hooks/useSubmoduleCommits";

export interface VcsSubmodulesProps {
  /** From `useSubmodules`. */
  status: "loading" | "ready" | "error";
  error: string | null;
  onRetry: () => void;
  submodules: SubmoduleInfo[];
  /** Per-path commit-list state, owned by `VcsPanel` via `useSubmoduleCommits`. */
  states: Record<string, SubmoduleCommitState>;
  onToggle: (path: string) => void;
  onLoadMore: (path: string) => void;
  onRetryCommits: (path: string) => void;
  onOpenDiff: (sha: string, submodule: string) => void;
  /** A "since <branch>" range is selected (already false under project scope). */
  ownCommitsOnly: boolean;
  isProject: boolean;
  /** Name of the branch the range is measured from (base or default branch), for wording ("since main"). */
  compareBranch: string;
  /** Submodule path of the commit open in the detail view, if any. */
  activePath?: string | null;
  /** Sha of the commit open in the detail view, if any. */
  activeSha?: string | null;
  /** Flips the shared range toggle to "all history" (the pin-missing reason's action). */
  onSwitchToAllHistory: () => void;
}

const RANGE_ICONS: Record<RangeIcon, typeof ArrowUp> = {
  "arrow-up": ArrowUp,
  diff: GitCompare,
  plus: Plus,
  alert: AlertTriangle,
  equal: Equal,
};

const FLAG_ICONS: Record<FlagIcon, typeof ArrowUp> = {
  pin: Pin,
  pencil: Pencil,
  dashed: CircleDashed,
};

function FlagGlyph({ icon }: { icon: FlagIcon }) {
  const Icon = FLAG_ICONS[icon];
  return <Icon size={11} aria-hidden />;
}

/** Path whose head ellipsizes while the last segment stays readable. */
function MiddleTruncatedPath({ path, bold }: { path: string; bold: boolean }) {
  const i = path.lastIndexOf("/");
  const head = i >= 0 ? path.slice(0, i + 1) : "";
  const last = i >= 0 ? path.slice(i + 1) : path;
  return (
    <span className={`vcs-submodules__path${bold ? " vcs-submodules__path--active" : ""}`} title={path}>
      {head ? <span className="vcs-submodules__path-head">{head}</span> : null}
      <span className="vcs-submodules__path-last">{last}</span>
    </span>
  );
}

/**
 * Top-level `.gitmodules` submodules, a section that follows the commit list. Presentational: the list
 * comes from `useSubmodules`, commit state/fetching from `useSubmoduleCommits` (both owned by `VcsPanel`).
 * Range wording and flags come from `describeSubmodule` — never the legacy `status`.
 */
export function VcsSubmodules({
  status,
  error,
  onRetry,
  submodules,
  states,
  onToggle,
  onLoadMore,
  onRetryCommits,
  onOpenDiff,
  ownCommitsOnly,
  isProject,
  compareBranch,
  activePath = null,
  activeSha = null,
  onSwitchToAllHistory,
}: VcsSubmodulesProps) {
  if (status === "error" && submodules.length === 0) {
    return (
      <div className="vcs-submodules">
        <div className="vcs-submodules__header">Submodules</div>
        <div className="vcs-submodules__error" role="alert">
          <span>Couldn’t list submodules</span>
          <button type="button" className="vcs-submodules__retry" onClick={onRetry} title={error ?? undefined}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  if (status === "loading" && submodules.length === 0) {
    return (
      <div className="vcs-submodules">
        <div className="vcs-submodules__header">Submodules</div>
        <div className="vcs-submodules__loading">Loading submodules…</div>
      </div>
    );
  }
  if (submodules.length === 0) return null;
  const ownOnly = ownCommitsOnly && !isProject;
  // The header names the submodule whose history is open (expanded) and holds the open commit.
  const openPath = activePath && states[activePath]?.expanded ? activePath : null;
  return (
    <div className="vcs-submodules">
      <div className="vcs-submodules__header">
        <span>Submodules</span>
        <span className="vcs-submodules__count">{submodules.length}</span>
        {openPath ? (
          <span className="vcs-submodules__hpath" title={openPath}>
            <span aria-hidden="true">·</span> {openPath}
          </span>
        ) : null}
      </div>
      <ul className="vcs-submodules__list">
        {submodules.map((s) => {
          const state = states[s.path];
          const expanded = state?.expanded ?? false;
          const model = describeSubmodule(s, ownOnly, compareBranch, !isProject);
          const active = activePath === s.path;
          const RangeIconCmp = model.range?.icon ? RANGE_ICONS[model.range.icon] : null;
          const uninit = s.status === "uninitialized";
          const missing = ownOnly && s.base?.kind === "missing";
          return (
            <li
              key={s.path}
              className={`vcs-submodules__row${expanded ? " vcs-submodules__row--expanded" : ""}`}
            >
              <button
                type="button"
                className="vcs-submodules__toggle"
                aria-expanded={expanded}
                aria-current={active ? "true" : undefined}
                onClick={() => onToggle(s.path)}
              >
                <span className="vcs-submodules__line1">
                  <ChevronRight
                    size={12}
                    aria-hidden
                    className={`vcs-submodules__chevron${expanded ? " vcs-submodules__chevron--open" : ""}`}
                  />
                  <MiddleTruncatedPath path={s.path} bold={active} />
                  {model.range ? (
                    <span
                      className={`vcs-submodules__range vcs-chip vcs-chip--${model.range.kind}`}
                      title={model.range.title}
                    >
                      {RangeIconCmp ? <RangeIconCmp size={11} aria-hidden /> : null}
                      {model.range.text}
                    </span>
                  ) : null}
                </span>
                <span className="vcs-submodules__line2">
                  <span className="vcs-submodules__branch" title={model.branch}>
                    {model.branch}
                  </span>
                  {model.sha ? <code className="vcs-submodules__sha">{model.sha}</code> : null}
                </span>
                {model.flags.length > 0 ? (
                  <span className="vcs-submodules__line3">
                    {model.flags.map((f) => (
                      <span key={f.id} className={`vcs-submodules__flag vcs-chip vcs-chip--${f.kind}`} title={f.title}>
                        <FlagGlyph icon={f.icon} />
                        {f.text}
                      </span>
                    ))}
                  </span>
                ) : null}
              </button>
              {expanded ? (
                <div className="vcs-submodules__expanded">
                  {uninit ? (
                    <div className="vcs-submodules__not-init">
                      <div>Not initialized</div>
                      <button
                        type="button"
                        className="vcs-submodules__copy"
                        title="Copy command"
                        onClick={() => {
                          void navigator.clipboard?.writeText(`git submodule update --init -- ${s.path}`);
                        }}
                      >
                        <code>git submodule update --init -- {s.path}</code>
                      </button>
                    </div>
                  ) : missing ? (
                    <div className="vcs-submodules__reason">
                      <div>
                        {compareBranch} pins <code>{(s.base?.pin ?? "").slice(0, 7)}</code>, which this checkout does not
                        have, so “since {compareBranch}” cannot be worked out. Fetch the submodule, or look at its whole
                        history.
                      </div>
                      <button type="button" className="vcs-submodules__retry" onClick={onSwitchToAllHistory}>
                        Switch list to all history
                      </button>
                    </div>
                  ) : state?.commits == null ? (
                    state?.error ? (
                      <div className="vcs-submodules__error" role="alert">
                        <span>Couldn’t load commits: {state.error}</span>
                        <button type="button" className="vcs-submodules__retry" onClick={() => onRetryCommits(s.path)}>
                          Retry
                        </button>
                      </div>
                    ) : (
                      <div className="vcs-submodules__loading">Loading commits…</div>
                    )
                  ) : (
                    <SubmoduleCommitList
                      path={s.path}
                      state={state}
                      ownOnly={ownOnly}
                      compareBranch={compareBranch}
                      dividerOk={!!s.base && s.base.kind !== "missing" && s.base.kind !== "new"}
                      activeSha={active ? activeSha : null}
                      onLoadMore={onLoadMore}
                      onOpenDiff={onOpenDiff}
                    />
                  )}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function SubmoduleCommitList({
  path,
  state,
  ownOnly,
  compareBranch,
  dividerOk,
  activeSha,
  onLoadMore,
  onOpenDiff,
}: {
  path: string;
  state: SubmoduleCommitState;
  ownOnly: boolean;
  compareBranch: string;
  dividerOk: boolean;
  activeSha: string | null;
  onLoadMore: (path: string) => void;
  onOpenDiff: (sha: string, submodule: string) => void;
}) {
  const commits = state.commits ?? [];
  // Trim the lookahead entry `hasMore` uses, mirroring the main list.
  const page = commits.slice(0, state.pageLimit);
  const own = splitOwnCommits(page);
  // Under "since <base>" the base boundary ends the list: once a pre-base commit is in the fetched data (the
  // lookahead entry included), loading more can add no rows.
  const hasMore =
    commits.length > state.pageLimit && (!ownOnly || splitOwnCommits(commits).length === commits.length);
  const shown = ownOnly ? own : page;
  const dividerAt = !ownOnly && dividerOk && own.length < page.length ? own.length : -1;
  return (
    <>
      {shown.length === 0 ? (
        <div className="vcs-submodules__empty">
          {ownOnly ? `No commits since ${compareBranch}` : "No commits"}
        </div>
      ) : (
        <ol className="vcs-list vcs-submodules__commits">
          {shown.map((c, i) => (
            <Fragment key={c.sha}>
              {i === dividerAt ? (
                <li className="vcs-list__divider" role="presentation">
                  from {compareBranch}
                </li>
              ) : null}
              <VcsCommitRow c={c} compact active={activeSha === c.sha} onOpen={(sha) => onOpenDiff(sha, path)} />
            </Fragment>
          ))}
        </ol>
      )}
      {hasMore ? (
        <div className="vcs-load-more-row">
          <button
            type="button"
            className="vcs-load-more"
            onClick={() => onLoadMore(path)}
            disabled={state.loading}
          >
            {state.loading ? "Loading…" : "Load 50 more"}
          </button>
          {state.loadMoreError ? (
            <span className="vcs-load-more-error">Failed to load more: {state.loadMoreError}</span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
