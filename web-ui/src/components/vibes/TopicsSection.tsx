import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Files, Pencil, Plus } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Vibe, VibeTopicSummary } from "@/api/types";
import { showToast } from "@/lib/toast";
import { TextEditor, attempt } from "./TextEditor";
import { topicSlug } from "./vibeModel";

function OpenTopic({ api, vibe, name, reload, onRemoved }: { api: ApiInstance; vibe: Vibe; name: string; reload: () => void; onRemoved: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  // Set while our own delete runs: refetching the deleted topic would 404 and its toast replace the Undo one.
  const removing = useRef(false);

  useEffect(() => {
    if (removing.current) return;
    let cancelled = false;
    void api.getVibeTopic(vibe.id, name).then(
      (topic) => {
        if (!cancelled) setText(topic.text);
      },
      () => {
        if (!cancelled && !removing.current) showToast("Couldn't open the topic.");
      },
    );
    return () => {
      cancelled = true;
    };
    // `vibe` changes when the daemon sees a write, ours or an agent's.
  }, [api, vibe, name]);

  if (text === null) return null;

  async function save(next: string) {
    const ok = await attempt(() => api.putVibeTopic(vibe.id, name, next), "Couldn't save the topic.");
    if (ok) {
      setText(next);
      setEditing(false);
      showToast("Topic saved.");
      reload();
    }
    return ok;
  }

  async function remove(old: string) {
    removing.current = true;
    if (!(await attempt(() => api.deleteVibeTopic(vibe.id, name), "Couldn't remove the topic."))) {
      removing.current = false;
      return;
    }
    onRemoved();
    reload();
    showToast(`Removed topic ${name}.`, {
      action: {
        label: "Undo",
        run: () => void attempt(() => api.putVibeTopic(vibe.id, name, old), "Couldn't restore the topic.").then(reload),
      },
    });
  }

  return editing ? (
    <TextEditor label={`Topic ${name}`} rows={5} initial={text} onSave={save} onCancel={() => setEditing(false)} />
  ) : (
    <>
      <div className="vibe-body">{text}</div>
      <div className="vibe-editor__actions">
        <button type="button" className="btn" onClick={() => void remove(text)}>
          Remove
        </button>
        <button type="button" className="btn" onClick={() => setEditing(true)}>
          <Pencil size={12} aria-hidden="true" /> Edit
        </button>
      </div>
    </>
  );
}

export function TopicsSection({
  api,
  vibe,
  topics,
  reload,
}: {
  api: ApiInstance;
  vibe: Vibe;
  topics: VibeTopicSummary[] | null;
  reload: () => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");

  async function add(text: string) {
    const slug = topicSlug(name);
    if (!slug || topics?.some((t) => t.name === slug)) {
      showToast(slug ? `Topic ${slug} already exists.` : "Give the topic a name.");
      return false;
    }
    const ok = await attempt(() => api.putVibeTopic(vibe.id, slug, text), "Couldn't add the topic.");
    if (ok) {
      setAdding(false);
      setName("");
      showToast(`Added topic ${slug}.`);
      reload();
    }
    return ok;
  }

  return (
    <section className="vibe-section" aria-label="Topics">
      <h4 className="vibe-section__head" title="Stored as memory/<topic>.md">
        <Files size={14} aria-hidden="true" />
        <span>Topics</span>
        {topics ? <span className="vibe-section__aux">{topics.length}</span> : null}
      </h4>
      {topics?.map((t) => (
        <div key={t.name}>
          <button type="button" className="vibe-topic" aria-expanded={open === t.name} onClick={() => setOpen(open === t.name ? null : t.name)}>
            {open === t.name ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            <span>{t.name}</span>
            <span className="vibe-topic__first">{t.firstLine}</span>
          </button>
          {open === t.name ? (
            <div className="vibe-topic__open">
              <OpenTopic api={api} vibe={vibe} name={t.name} reload={reload} onRemoved={() => setOpen(null)} />
            </div>
          ) : null}
        </div>
      ))}
      {topics && !topics.length ? (
        <p className="vibe-note">No topics yet. The Vibe adds one when a subject needs more than a line.</p>
      ) : null}
      {adding ? (
        <>
          <input
            className="vibe-input"
            autoFocus
            aria-label="Topic name"
            placeholder="topic name"
            autoComplete="off"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <TextEditor label="Topic text" rows={4} autoFocus={false} onSave={add} onCancel={() => setAdding(false)} />
        </>
      ) : (
        <button type="button" className="vibe-add" onClick={() => setAdding(true)}>
          <Plus size={12} aria-hidden="true" /> Add a topic
        </button>
      )}
    </section>
  );
}
