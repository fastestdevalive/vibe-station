import { Folder as FolderIcon } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Folder, Worktree } from "@/api/types";
import { WorktreeIcon } from "@/components/shared/WorktreeIcon";
import { apiErrorText } from "@/lib/apiErrorText";
import { worktreeLabel } from "@/lib/sessionLabel";
import { showToast } from "@/lib/toast";
import { useFoldersStore } from "@/store/foldersStore";
import { Dialog } from "./Dialog";

interface ArchivedDialogProps {
  open: boolean;
  projectName: string;
  worktrees: Worktree[];
  /** Archived folders, each with the worktree it sits in (none = project root). */
  folders: { folder: Folder; within?: string }[];
  api: ApiInstance;
  onClose: () => void;
}

/** A project's archived worktrees and folders, each with Unarchive: their only other surface is nowhere. */
export function ArchivedDialog({ open, projectName, worktrees, folders, api, onClose }: ArchivedDialogProps) {
  const back = (name: string) => showToast(`Back in the sidebar: ${name}.`);
  const fail = (err: unknown) => showToast(apiErrorText(err, "Couldn't unarchive it."));
  const rows = [
    ...[...worktrees]
      .sort((a, b) => (b.hiddenAt ?? "").localeCompare(a.hiddenAt ?? ""))
      .map((w) => ({
        key: w.id,
        name: worktreeLabel(w),
        icon: <WorktreeIcon size={14} />,
        unarchive: () => api.unhideWorktree(w.id).then(() => back(worktreeLabel(w))),
      })),
    ...folders.map(({ folder, within }) => {
      const name = `/${folder.dir}${within ? ` in ${within}` : ""}`;
      return {
        key: `${folder.baseKind}:${folder.baseId}:${folder.dir}`,
        name,
        icon: <FolderIcon size={14} aria-hidden />,
        unarchive: () =>
          api
            .hideFolder({ baseKind: folder.baseKind, baseId: folder.baseId, dir: folder.dir, value: false })
            .then((next) => {
              useFoldersStore.getState().upsertFolder(next);
              back(name);
            }),
      };
    }),
  ];
  return (
    <Dialog open={open} title={`Archived in ${projectName}`} onClose={onClose}>
      <p className="sb-note">Hidden from the sidebar. Files, branches and agents are untouched.</p>
      {rows.length === 0 ? (
        <p className="sb-note">Nothing archived.</p>
      ) : (
        <ul className="sb-archived">
          {rows.map((row) => (
            <li key={row.key}>
              {row.icon}
              <span className="sb-archived__name">{row.name}</span>
              <button type="button" className="btn" aria-label={`Unarchive ${row.name}`} onClick={() => void row.unarchive().catch(fail)}>
                Unarchive
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
