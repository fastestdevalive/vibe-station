import { useState } from "react";
import { FileText, Folder, Pencil } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Vibe } from "@/api/types";
import { showToast } from "@/lib/toast";
import { ExternalEditBanner } from "./ExternalEditBanner";
import { MemorySection } from "./MemorySection";
import { TextEditor, attempt } from "./TextEditor";
import { TopicsSection } from "./TopicsSection";
import type { VibeFiles } from "./useVibeFiles";
import { tildePath } from "./vibeModel";

/** Who it is, Memory, Topics, Working folder. */
export function VibeSideColumn({
  api,
  vibe,
  files,
  onBrowse,
}: {
  api: ApiInstance;
  vibe: Vibe;
  files: VibeFiles;
  /** Phones only: with no tools pane, the folder is browsed from here. */
  onBrowse?: () => void;
}) {
  const [editingAbout, setEditingAbout] = useState(false);
  const memoryEdit = files.external.find((e) => e.file === "MEMORY.md");

  async function saveAbout(text: string) {
    const ok = await attempt(() => api.putVibeAbout(vibe.id, text), "Couldn't save who it is.");
    if (ok) {
      setEditingAbout(false);
      showToast(`Saved who ${vibe.name} is (VIBE.md).`);
      files.reload();
    }
    return ok;
  }

  return (
    <aside className="vibe-side" aria-label={`About ${vibe.name}`}>
      {files.error ? (
        <p className="vibe-error" role="alert">
          {files.error}
        </p>
      ) : null}
      <section className="vibe-section" aria-label="Who it is">
        <h4 className="vibe-section__head" title="VIBE.md, kept by vibe-station outside the working folder">
          <FileText size={14} aria-hidden="true" />
          <span>Who it is</span>
          <span className="vibe-section__aux">VIBE.md</span>
          {!editingAbout && files.about !== null ? (
            <button type="button" className="icon-btn" aria-label="Edit who it is" title="Edit" onClick={() => setEditingAbout(true)}>
              <Pencil size={13} aria-hidden="true" />
            </button>
          ) : null}
        </h4>
        {editingAbout ? (
          <TextEditor label="Who it is" rows={5} initial={files.about ?? ""} onSave={saveAbout} onCancel={() => setEditingAbout(false)} />
        ) : files.about !== null ? (
          <div className="vibe-body">{files.about || <span className="vibe-muted">Not written yet.</span>}</div>
        ) : null}
      </section>
      <MemorySection
        api={api}
        vibe={vibe}
        entries={files.memory}
        reload={files.reload}
        banner={memoryEdit ? <ExternalEditBanner api={api} vibeId={vibe.id} {...memoryEdit} onDone={files.reload} /> : null}
      />
      <TopicsSection api={api} vibe={vibe} topics={files.topics} reload={files.reload} />
      <section className="vibe-section" aria-label="Working folder">
        <h4 className="vibe-section__head">
          <Folder size={14} aria-hidden="true" />
          <span>Working folder</span>
          <span className="vibe-section__aux">
            {vibe.folderFileCount} {vibe.folderFileCount === 1 ? "file" : "files"}
          </span>
        </h4>
        <div className="vibe-folder" title={vibe.folder}>
          {tildePath(vibe.folder)}
        </div>
        <p className="vibe-note">A plain folder: no version control, no PR. Its chats read and write it.</p>
        {onBrowse ? (
          <button type="button" className="btn vibe-folder__browse" onClick={onBrowse}>
            Browse files and artifacts
          </button>
        ) : null}
      </section>
    </aside>
  );
}
