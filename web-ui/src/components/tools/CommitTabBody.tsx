import { useEffect, useState, type CSSProperties } from "react";
import type { ApiInstance } from "@/api";
import type { ChangedPathEntry, FileScope } from "@/api/types";
import { ChangedFileList } from "@/components/layout/ChangedFileList";
import { FilePreviewPane } from "@/components/layout/FilePreviewPane";
import { CommitListSash, useCommitListWidth } from "@/components/tools/CommitListSash";
import { getShaFiles, setShaFiles, vcsKey } from "@/components/vcs/vcsCacheStore";

interface CommitTabBodyProps {
  api: ApiInstance;
  id: string;
  scope: FileScope;
  sha: string;
  submodule?: string;
}

/** A commit tab: its changed files beside the selected file's diff. */
export function CommitTabBody({ api, id, scope, sha, submodule }: CommitTabBodyProps) {
  const [entries, setEntries] = useState<ChangedPathEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const list = useCommitListWidth(id);

  useEffect(() => {
    let live = true;
    const key = vcsKey(scope, id, submodule);
    const show = (list: ChangedPathEntry[]) => {
      setEntries(list);
      setSelected(list[0]?.path ?? null);
    };
    setError(null);
    setEntries(null);
    const cached = getShaFiles(key, sha);
    if (cached) show(cached);
    else {
      api.listChangedPaths(id, "commit", sha, scope, submodule).then(
        (list) => {
          if (!live) return;
          setShaFiles(key, sha, list);
          show(list);
        },
        (e: unknown) => {
          if (live) setError(e instanceof Error ? e.message : "Could not resolve commit sha");
        },
      );
    }
    return () => {
      live = false;
    };
  }, [api, id, scope, sha, submodule]);

  return (
    <div className="tools-commit">
      <div
        className="tools-commit__files"
        style={list.width === undefined ? undefined : ({ "--tools-commit-list-w": `${list.width}px` } as CSSProperties)}
      >
        <div className="tools-commit__head">
          Commit <code>{sha.slice(0, 7)}</code>
          {submodule ? <span className="tools-commit__sub">{submodule}</span> : null}
        </div>
        <ChangedFileList
          entries={entries ?? []}
          loading={!entries && !error}
          error={error}
          controlled={{ activePath: selected, onSelect: setSelected }}
          api={api}
          detailsScope={{ scope, scopeId: id, baseLabel: "commit", pathPrefix: submodule }}
        />
      </div>
      <CommitListSash list={list} />
      <div className="tools-commit__diff">
        <FilePreviewPane
          api={api}
          worktreeId={id}
          scope={scope}
          controlled={{
            path: selected,
            scope: "commit",
            commitSha: sha,
            submodule,
            deleted: entries?.find((e) => e.path === selected)?.status === "D",
          }}
        />
      </div>
    </div>
  );
}
