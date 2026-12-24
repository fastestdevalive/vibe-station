import { useState } from "react";
import type { ApiInstance } from "@/api";
import type { NewSpaceMember } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { openBase } from "@/lib/baseRoutes";
import { useSpacesStore } from "@/store/spacesStore";
import { createSpace, nextSpaceName, spaceRef } from "./spaceActions";
import { memberName, plural, ruleAgentIds } from "./spaceData";
import { SpaceFields } from "./SpaceFields";
import "@/styles/spaces.css";

/** Rename / re-icon `spaceId`, or name a new space made from `members` (nothing is created until Save). */
export function SpaceNameDialog({
  api,
  spaceId,
  members,
  onClose,
}: {
  api: ApiInstance;
  spaceId?: string;
  members?: NewSpaceMember[];
  onClose: () => void;
}) {
  const space = useSpacesStore((s) => s.spaces.find((x) => x.id === spaceId));
  const [name, setName] = useState(() => space?.name ?? (members?.[0] ? memberName(members[0]).replace(/^\//, "") : nextSpaceName()));
  const [icon, setIcon] = useState(space?.icon ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agents] = useState(() => {
    const ids = (members ?? []).flatMap((m) => (m.kind === "session" ? [m.sessionId!] : ruleAgentIds(m)));
    return new Set(ids).size;
  });

  async function save() {
    const next = name.trim();
    if (!next || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (spaceId) {
        useSpacesStore.getState().upsertSpace(await api.patchSpace(spaceId, { name: next, icon: icon || null }));
      } else {
        const made = await createSpace(api, { name: next, ...(icon ? { icon } : {}), ...(members ? { members } : {}) });
        openBase(spaceRef(made.id));
      }
      onClose();
    } catch {
      setError("Couldn't save the space. Try again.");
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={spaceId ? "Rename space" : "New space"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      {!spaceId ? <p className="space-hint">It holds {plural(agents, "agent")} so far. Drag more onto it any time.</p> : null}
      <SpaceFields name={name} icon={icon} onName={setName} onIcon={setIcon} onSubmit={() => void save()} />
      {error ? <div className="dialog-error" role="alert">{error}</div> : null}
    </Dialog>
  );
}
