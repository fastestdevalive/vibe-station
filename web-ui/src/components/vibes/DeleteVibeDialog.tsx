import { useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import type { Vibe, VibeDeletePreview } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { apiErrorText } from "@/lib/apiErrorText";
import { showToast } from "@/lib/toast";
import { useVibesStore } from "@/store/vibesStore";
import { tildePath } from "./vibeModel";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function DeleteVibeDialog({
  api,
  vibe,
  onClose,
  onDeleted,
}: {
  api: ApiInstance;
  vibe: Vibe;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [preview, setPreview] = useState<VibeDeletePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .getVibeDeletePreview(vibe.id)
      .then((p) => !cancelled && setPreview(p))
      .catch((e) => !cancelled && setError(apiErrorText(e, "Couldn't check what would be erased.")));
    return () => {
      cancelled = true;
    };
  }, [api, vibe.id]);

  async function remove() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteVibe(vibe.id);
      const folder = preview.folder.isSymlink ? "" : ` and ${tildePath(preview.folder.path)}`;
      showToast(`Deleted ${vibe.name}, its chats and memory${folder}.`);
      onDeleted();
      useVibesStore.getState().removeVibe(vibe.id);
    } catch (e) {
      setError(apiErrorText(e, "Couldn't delete the Vibe."));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={`Delete ${vibe.name}?`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" data-autofocus onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn vibe-btn-danger" disabled={!preview || busy} onClick={() => void remove()}>
            Delete {vibe.name}
          </button>
        </>
      }
    >
      {preview ? (
        <div className="vibe-delete">
          <p>This erases, and can&apos;t be undone:</p>
          <ul>
            <li>its {plural(preview.chatCount, "chat")}</li>
            <li>
              its memory: who it is, {plural(preview.memory.entries, "memory", "memories")} and{" "}
              {plural(preview.memory.topics, "topic")}
            </li>
            {preview.folder.isSymlink ? null : (
              <li>
                its working folder {tildePath(preview.folder.path)} ({plural(preview.folder.fileCount, "file")})
              </li>
            )}
            <li>its pins, layout and space entries</li>
          </ul>
          {preview.folder.isSymlink ? <p>{tildePath(preview.folder.path)} is a link, so it stays where it is.</p> : null}
          <p>
            {preview.runningCount > 0
              ? `${plural(preview.runningCount, "running chat is", "running chats are")} stopped first. `
              : ""}
            Agents it started in projects stay where they are.
          </p>
        </div>
      ) : null}
      {error ? (
        <p className="vibe-error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
