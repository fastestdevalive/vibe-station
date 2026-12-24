import { useState } from "react";
import type { ApiInstance } from "@/api";
import type { Project } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { useFileSearch } from "@/hooks/useFileSearch";
import { useServerStore } from "@/hooks/useServerStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { showToast } from "@/lib/toast";
import { PLACEHOLDER_GLYPHS, ProjectIcon } from "./ProjectIcon";

const IMAGE = /\.(png|svg|jpe?g|webp|ico)$/i;

type Pick_ = { kind: "keep" } | { kind: "file"; path: string } | { kind: "glyph"; key: string };

/** "Icon for <project>": the current real icon, an image from the project, or a placeholder glyph. */
export function ChangeIconDialog({ api, project, onClose }: { api: ApiInstance; project: Project; onClose: () => void }) {
  const [pick, setPick] = useState<Pick_>({ kind: "keep" });
  const [browsing, setBrowsing] = useState(false);
  const [query, setQuery] = useState(".png");
  const [saving, setSaving] = useState(false);
  const { files } = useFileSearch(api, browsing ? project.id : null, query, "project");
  const images = files.filter((f) => IMAGE.test(f)).slice(0, 12);
  const current = project.icon?.replace(/^file:/, "");

  async function save() {
    if (pick.kind === "keep") return onClose();
    setSaving(true);
    try {
      // A file icon wins over a glyph, so picking a glyph clears it.
      const res =
        pick.kind === "file"
          ? await api.setProjectIcon(project.id, { path: pick.path })
          : await api.patchProject(project.id, { icon: null, iconPlaceholder: pick.key });
      useServerStore.setState((s) => ({ projects: s.projects.map((p) => (p.id === project.id ? res.project : p)) }));
      showToast(`${project.name}'s icon is set${pick.kind === "glyph" ? " (a placeholder)" : ""}. Agents stop looking for one.`);
      onClose();
    } catch (err) {
      showToast(apiErrorText(err, "Couldn't set the icon."));
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      title={`Icon for ${project.name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={saving} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      {current ? (
        <button type="button" className="sb-iconrow" aria-pressed={pick.kind === "keep"} onClick={() => setPick({ kind: "keep" })}>
          <ProjectIcon project={project} size={24} />
          <span>Project icon</span>
          <small className="sb-mono">{current}</small>
        </button>
      ) : (
        <p className="sb-note">No real icon found yet. Agents started in {project.name} look for one until an icon is set.</p>
      )}
      <button type="button" className="sb-iconrow" aria-expanded={browsing} onClick={() => setBrowsing((v) => !v)}>
        <span>Pick an image in the project…</span>
        <small>{pick.kind === "file" ? pick.path : "png, svg, jpg or webp"}</small>
      </button>
      {browsing ? (
        <>
          <input className="sb-iconsearch" aria-label="Search images" value={query} onChange={(e) => setQuery(e.target.value)} />
          <ul className="sb-archived">
            {images.map((f) => (
              <li key={f}>
                <button type="button" className="sb-iconrow sb-mono" aria-pressed={pick.kind === "file" && pick.path === f} onClick={() => setPick({ kind: "file", path: f })}>
                  {f}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p className="sb-note">Or a placeholder glyph</p>
      <div className="sb-glyphs">
        {Object.entries(PLACEHOLDER_GLYPHS).map(([key, Glyph]) => (
          <button
            key={key}
            type="button"
            aria-label={key}
            aria-pressed={pick.kind === "glyph" ? pick.key === key : !current && project.iconPlaceholder === key}
            onClick={() => setPick({ kind: "glyph", key })}
          >
            <Glyph size={16} aria-hidden />
          </button>
        ))}
      </div>
      <p className="sb-note">Setting either one, real or placeholder, stops agents from looking for an icon.</p>
    </Dialog>
  );
}
