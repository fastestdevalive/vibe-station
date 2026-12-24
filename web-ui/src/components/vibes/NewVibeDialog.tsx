import { useId, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import type { ApiInstance } from "@/api";
import { Dialog } from "@/components/dialogs/Dialog";
import { Input } from "@/components/ui/Input";
import { apiErrorText } from "@/lib/apiErrorText";
import { pathForBase } from "@/lib/baseRoutes";
import { useVibesStore } from "@/store/vibesStore";
import { BotGrid, randomBot } from "./BotPicker";
import { VibeSetupFields, type VibeSetup } from "./VibeSetupFields";
import { previewVibeFolder } from "./vibeModel";

export function NewVibeDialog({ api, onClose }: { api: ApiInstance; onClose: () => void }) {
  const navigate = useNavigate();
  const formId = useId();
  const vibes = useVibesStore((s) => s.vibes);
  const [name, setName] = useState("");
  const [icon, setIcon] = useState(randomBot);
  const [setup, setSetup] = useState<VibeSetup>({ cli: "claude", model: "", modeId: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();
  const folder = previewVibeFolder(trimmed, vibes);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const vibe = await api.createVibe({
        name: trimmed,
        icon,
        defaultCli: setup.cli,
        ...(setup.modeId ? { defaultModeId: setup.modeId } : {}),
        ...(setup.model ? { defaultModel: setup.model } : {}),
      });
      useVibesStore.getState().upsertVibe(vibe);
      onClose();
      navigate(pathForBase({ kind: "vibe", id: vibe.id, dir: "" }));
    } catch (err) {
      setError(apiErrorText(err, "Couldn't create the Vibe."));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="New Vibe"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn vibe-foot-start" onClick={() => setIcon(randomBot())}>
            Surprise me
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn btn--primary" disabled={!trimmed || busy}>
            Create
          </button>
        </>
      }
    >
      <form id={formId} className="vibe-form" onSubmit={(e) => void create(e)}>
        <label className="vibe-field">
          <span>Name</span>
          <Input data-autofocus value={name} placeholder="Research" autoComplete="off" onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="vibe-field">
          <span>Look</span>
          <BotGrid value={icon} onChange={setIcon} />
        </div>
        <VibeSetupFields api={api} value={setup} onChange={setSetup} />
        <p className="vibe-note">
          {trimmed
            ? `Works in ${folder.path}${folder.taken ? " (that name is taken)" : ""}.`
            : "Works in ~/vibes/<name>."}{" "}
          New chats start with these; each chat can change its own.
        </p>
        {error ? (
          <p className="vibe-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
