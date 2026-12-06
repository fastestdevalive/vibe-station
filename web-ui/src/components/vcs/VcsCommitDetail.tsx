import { ChevronDown, ChevronUp, Copy, RefreshCw } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import type { ApiInstance } from "@/api";
import type { ChangedPathEntry, CommitLogEntry, FileScope } from "@/api/types";
import { ChangedFileList } from "@/components/layout/ChangedFileList";
import { RailHeader } from "@/components/layout/RailHeader";
import { relativeTime } from "@/components/tools/VcsCommitRow";
import { copyText } from "@/lib/copyText";

export interface VcsCommitDetailProps {
  api: Pick<ApiInstance, "statPath">;
  /** The worktree (or project) the commit belongs to: Details of its files resolve against it. */
  scopeId: string;
  scope: FileScope;
  /** Submodule dir when the commit belongs to a submodule: its file paths are relative to it. */
  submodule?: string;
  /** The commit's list entry when it is in the cache (subject, author, totals); null otherwise. */
  commit: CommitLogEntry | null;
  sha: string;
  /** Changed files of this commit (`VcsPanel` owns the fetch and the per-sha cache). */
  entries: ChangedPathEntry[];
  filesLoading: boolean;
  filesError: string | null;
  selectedPath: string | null;
  onSelectPath: (path: string) => void;
  /** Older = the next entry of the list in scope; newer = the previous one. */
  canOlder: boolean;
  canNewer: boolean;
  /** Why older/newer are unavailable when the list cannot be stepped (e.g. the base pin is missing). Used as the
   *  buttons' title; either way they are disabled. A commit with no cache entry gets its own reason. */
  navDisabledReason?: string;
  onOlder: () => void;
  onNewer: () => void;
  /** 1-based place of this commit in the list in scope (`‹ Commits · 3 of 12`); omitted when it is not in the list. */
  position?: { n: number; total: number };
  /** Back to the commit list level ("Commits" button; Esc in the files list). */
  onUp: () => void;
  /** False while this level is hidden (inert): its header must not register the chip reserve / pane controls. */
  hostActive?: boolean;
}

const NOT_LOADED = "Not in the loaded list";

/** The full message minus its subject line (the subject is already shown above); "" when nothing else remains. */
export function messageBody(subject: string, body: string): string {
  const trimmed = body.trim();
  if (trimmed === "") return "";
  const nl = trimmed.indexOf("\n");
  const first = (nl === -1 ? trimmed : trimmed.slice(0, nl)).trim();
  if (first !== subject.trim()) return trimmed;
  return nl === -1 ? "" : trimmed.slice(nl + 1).trim();
}

/**
 * Level 2 of the docked sidebar: `‹ Commits` and older/newer on the 35px header, then ONE compact block (subject
 * clamped to two lines with an in-place message chevron, then `author · time · sha · +n −n`), then the file list
 * with its own 26px header (count, and the submodule path for a submodule commit). Only the file list scrolls.
 * `]` = older, `[` = newer (focus inside the sidebar); Esc in the files list = up. The diff pane stays where it is.
 */
export function VcsCommitDetail({
  api,
  scopeId,
  scope,
  submodule,
  commit,
  sha,
  entries,
  filesLoading,
  filesError,
  selectedPath,
  onSelectPath,
  canOlder,
  canNewer,
  navDisabledReason,
  position,
  onOlder,
  onNewer,
  onUp,
  hostActive = true,
}: VcsCommitDetailProps) {
  // Kept across older/newer: this instance is never re-keyed by sha.
  const [messageOpen, setMessageOpen] = useState(false);
  const shortSha = sha.slice(0, 7);
  const body = commit ? messageBody(commit.subject, commit.body) : "";
  const hasBody = body !== "";
  const navReason = navDisabledReason ?? (commit === null ? NOT_LOADED : undefined);
  const olderOk = canOlder && !navReason;
  const newerOk = canNewer && !navReason;
  const subject = commit ? commit.subject || "(no message)" : `Commit ${shortSha}`;
  const filesCount = !filesLoading && !filesError ? entries.length : null;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "]" && olderOk) {
      e.preventDefault();
      onOlder();
    } else if (e.key === "[" && newerOk) {
      e.preventDefault();
      onNewer();
    }
  };

  const onFilesKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onUp();
    }
  };

  return (
    <div className="vcs-commit-detail" onKeyDown={onKeyDown}>
      <RailHeader
        mode="commit"
        host={hostActive ? "mode" : "none"}
        className="vcs-commit-detail__head"
        left={
          <button type="button" className="vcs-commit-detail__up" onClick={onUp}>
            <span aria-hidden="true">‹</span> Commits
            {position ? (
              <span className="vcs-commit-detail__pos">
                <span aria-hidden="true">·</span> {position.n} of {position.total}
              </span>
            ) : null}
          </button>
        }
        right={
          // One stepper, newer first (the list is newest-first, so up = newer). `aria-disabled` instead of `disabled`:
          // the buttons stay focusable and keep their reason as the title.
          <div className="vcs-stepper" role="group" aria-label="Step through commits">
            <button
              type="button"
              className="rail-header__ib"
              aria-label="Newer commit"
              aria-disabled={newerOk ? undefined : "true"}
              title={navReason ?? (newerOk ? "Newer commit ( [ )" : "No newer commit")}
              onClick={() => {
                if (newerOk) onNewer();
              }}
            >
              <ChevronUp size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="rail-header__ib"
              aria-label="Older commit"
              aria-disabled={olderOk ? undefined : "true"}
              title={navReason ?? (olderOk ? "Older commit ( ] )" : "No older commit")}
              onClick={() => {
                if (olderOk) onOlder();
              }}
            >
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          </div>
        }
      />
      <div className="vcs-commit-detail__block">
        <div className="vcs-commit-detail__subject-row">
          <div className="vcs-commit-detail__subject" title={subject}>
            {subject}
          </div>
          {hasBody ? (
            <button
              type="button"
              className="vcs-commit-detail__chev"
              aria-expanded={messageOpen}
              aria-label={messageOpen ? "Hide message" : "Show message"}
              title={messageOpen ? "Hide message" : "Show message"}
              onClick={() => setMessageOpen((v) => !v)}
            >
              <ChevronDown size={14} aria-hidden="true" className={messageOpen ? "vcs-commit-detail__chev-open" : undefined} />
            </button>
          ) : null}
        </div>
        <div className="vcs-commit-detail__meta">
          {commit ? (
            <>
              <span className="vcs-commit-detail__author">{commit.authorName}</span>
              <span className="vcs-commit-detail__author-sep" aria-hidden="true">
                ·
              </span>
              <span className="vcs-commit-detail__time" title={commit.date}>
                {relativeTime(commit.date)}
              </span>
              <span aria-hidden="true">·</span>
            </>
          ) : (
            <>
              <span className="vcs-commit-detail__muted">{NOT_LOADED}</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <button
            type="button"
            className="vcs-commit-detail__sha"
            // The full sha, plus the author (hidden below ~240px by the container query).
            title={commit ? `${sha}\n${commit.authorName}` : sha}
            aria-label="Copy full sha"
            // Synchronous copy in the click handler (the clipboard write stays inside the user gesture).
            onClick={() => void copyText(sha)}
          >
            {shortSha}
            <Copy size={11} aria-hidden="true" className="vcs-commit-detail__sha-icon" />
          </button>
          {commit ? (
            <span className="vcs-commit-detail__totals">
              <span className="vcs-row__add">+{commit.insertions.toLocaleString()}</span>
              <span className="vcs-row__del">−{commit.deletions.toLocaleString()}</span>
            </span>
          ) : null}
        </div>
        {hasBody && messageOpen ? <pre className="vcs-commit-detail__message">{body}</pre> : null}
      </div>
      <div className="vcs-commit-detail__files-head">
        <span>Files</span>
        <span className="vcs-commit-detail__count">
          {filesLoading ? <RefreshCw size={11} aria-hidden="true" className="vcs-panel__spin" /> : filesCount}
        </span>
        {submodule ? (
          <span className="vcs-commit-detail__chip" title={submodule}>
            {submodule}
          </span>
        ) : null}
      </div>
      <div className="vcs-commit-detail__files" onKeyDown={onFilesKeyDown}>
        <ChangedFileList
          entries={entries}
          loading={filesLoading}
          error={filesError}
          controlled={{ activePath: selectedPath, onSelect: onSelectPath }}
          api={api}
          detailsScope={{ scope, scopeId, baseLabel: "commit", pathPrefix: submodule }}
        />
      </div>
    </div>
  );
}
