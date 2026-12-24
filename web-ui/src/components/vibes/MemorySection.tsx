import { useState } from "react";
import { History, Pencil, Plus, X } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { MemoryEntry, Vibe } from "@/api/types";
import { showToast } from "@/lib/toast";
import { TextEditor, attempt } from "./TextEditor";
import { MEMORY_CAP } from "./vibeModel";

/** Entries are one line each on the daemon; newlines typed here are folded into spaces. */
const oneLine = (text: string) => text.replace(/\s*\n\s*/g, " ").trim();

export function MemorySection({
  api,
  vibe,
  entries,
  banner,
  reload,
}: {
  api: ApiInstance;
  vibe: Vibe;
  entries: MemoryEntry[] | null;
  banner?: React.ReactNode;
  reload: () => void;
}) {
  /** An entry id, or "new". */
  const [editing, setEditing] = useState<string | null>(null);
  const n = entries?.length ?? 0;

  async function save(text: string, entryId?: string): Promise<boolean> {
    const value = oneLine(text);
    if (!value) return false;
    const ok = await attempt(
      () => (entryId ? api.replaceVibeMemory(vibe.id, entryId, value) : api.addVibeMemory(vibe.id, value)),
      "Couldn't save the memory entry.",
    );
    if (ok) {
      setEditing(null);
      showToast(entryId ? "Memory entry saved." : `Added to ${vibe.name}'s memory.`);
      reload();
    }
    return ok;
  }

  async function remove(entry: MemoryEntry) {
    if (!(await attempt(() => api.deleteVibeMemory(vibe.id, entry.entryId), "Couldn't remove the entry."))) return;
    reload();
    showToast(`Removed from ${vibe.name}'s memory.`, {
      action: {
        label: "Undo",
        run: () =>
          void attempt(() => api.addVibeMemory(vibe.id, entry.text), "Couldn't restore the entry.").then(reload),
      },
    });
  }

  return (
    <section className="vibe-section" aria-label="Memory">
      <h4 className="vibe-section__head" title="MEMORY.md, kept by vibe-station outside the working folder. Capped at 200 lines.">
        <History size={14} aria-hidden="true" />
        <span>Memory</span>
        {entries ? (
          <span className="vibe-section__aux">
            {n} {n === 1 ? "entry" : "entries"} · {n}/{MEMORY_CAP} lines
          </span>
        ) : null}
      </h4>
      {banner}
      {entries?.map((entry) =>
        editing === entry.entryId ? (
          <TextEditor
            key={entry.entryId}
            label="Memory entry"
            rows={2}
            initial={entry.text}
            onSave={(t) => save(t, entry.entryId)}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <div key={entry.entryId} className="vibe-row">
            <span className="vibe-row__text">{entry.text}</span>
            <span className="vibe-row__actions">
              <button type="button" className="icon-btn" aria-label="Edit entry" title="Edit" onClick={() => setEditing(entry.entryId)}>
                <Pencil size={12} aria-hidden="true" />
              </button>
              <button type="button" className="icon-btn" aria-label="Remove entry" title="Remove" onClick={() => void remove(entry)}>
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          </div>
        ),
      )}
      {entries === null ? null : editing === "new" ? (
        <TextEditor label="New memory entry" rows={2} onSave={(t) => save(t)} onCancel={() => setEditing(null)} />
      ) : n >= MEMORY_CAP ? (
        <p className="vibe-note">MEMORY.md is at the {MEMORY_CAP}-line limit. Remove or shorten an entry to add one.</p>
      ) : (
        <button type="button" className="vibe-add" onClick={() => setEditing("new")}>
          <Plus size={12} aria-hidden="true" /> Add a memory
        </button>
      )}
      <p className="vibe-note">Chats already running keep the memory they started with; new chats get this.</p>
    </section>
  );
}
