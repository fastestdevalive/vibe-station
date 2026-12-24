import { useState } from "react";
import { Plus } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Vibe } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { cliDisplayName } from "@/lib/cliNames";
import { showToast } from "@/lib/toast";
import { useVibesStore } from "@/store/vibesStore";
import { attempt } from "./TextEditor";
import { VibeSetupFields, type VibeSetup } from "./VibeSetupFields";

function DefaultsDialog({ api, vibe, onClose }: { api: ApiInstance; vibe: Vibe; onClose: () => void }) {
  const [setup, setSetup] = useState<VibeSetup>({
    cli: vibe.defaultCli,
    model: vibe.defaultModel ?? "",
    modeId: vibe.defaultModeId ?? "",
  });
  async function save() {
    const ok = await attempt(async () => {
      useVibesStore.getState().upsertVibe(
        await api.patchVibe(vibe.id, {
          defaultCli: setup.cli,
          defaultModel: setup.model || null,
          defaultModeId: setup.modeId || null,
        }),
      );
    }, "Couldn't change what new chats start on.");
    if (!ok) return;
    showToast(`New ${vibe.name} chats use ${setup.model || cliDisplayName(setup.cli)}. Chats already open keep theirs.`);
    onClose();
  }
  return (
    <Dialog
      open
      title="New chats start on"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      <div className="vibe-form">
        <VibeSetupFields api={api} value={setup} onChange={setSetup} />
      </div>
    </Dialog>
  );
}

/** Chats header bar for a Vibe: count, primary New chat action, and the Vibe's defaults dialog. */
export function VibeStartBox({
  api,
  vibe,
  chatCount,
  onNewChat,
}: {
  api: ApiInstance;
  vibe: Vibe;
  chatCount: number;
  onNewChat: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="vibe-start">
      <div className="vibe-start__row">
        <h4 className="vibe-heading">Chats · {chatCount}</h4>
        <div className="vibe-start__actions">
          <button
            type="button"
            className="vibe-start__defaults"
            title="What new chats of this Vibe start with. Each chat can change its own."
            onClick={() => setOpen(true)}
          >
            Change defaults for new chats
          </button>
          <button type="button" className="btn btn--primary" onClick={onNewChat}>
            <Plus size={14} aria-hidden="true" />
            New chat
          </button>
        </div>
      </div>
      {open ? <DefaultsDialog api={api} vibe={vibe} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}
