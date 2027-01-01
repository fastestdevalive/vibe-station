import { useState } from "react";
import { openAgent } from "@/components/map/mapNavigation";
import type { ApiInstance } from "@/api";
import type { Session, Space } from "@/api/types";
import { Dialog } from "@/components/dialogs/Dialog";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";
import { spaceSessionIds } from "@/lib/spaceMembership";
import { getFocusedTab } from "@/store/baseLayoutStore";
import { useSpacesStore } from "@/store/spacesStore";
import { showTabInSpace, spaceRef } from "./spaceActions";
import { placeName, projectName, worktreeName } from "./spaceData";
import { terminalTab } from "@/lib/baseLayout";
import "@/styles/spaces.css";

export interface Place {
  key: string;
  baseKind: "project" | "worktree";
  baseId: string;
  dir: string;
  agents: string[];
}

const placeKey = (kind: string, id: string, dir: string) => `${kind}:${id}:${dir}`;

/** The places a space's members live in (rule members count even with no agent yet). */
export function spacePlaces(space: Space, sessions: Session[]): Place[] {
  const out = new Map<string, Place>();
  const at = (baseKind: Place["baseKind"], baseId: string, dir: string) => {
    const key = placeKey(baseKind, baseId, dir);
    let p = out.get(key);
    if (!p) out.set(key, (p = { key, baseKind, baseId, dir, agents: [] }));
    return p;
  };
  for (const id of spaceSessionIds(space, sessions)) {
    const s = sessions.find((x) => x.id === id);
    if (!s || s.vibeId) continue;
    const baseId = s.worktreeId ?? s.projectId;
    if (baseId) at(s.worktreeId ? "worktree" : "project", baseId, s.dir ?? "").agents.push(sessionLabel(s));
  }
  for (const m of space.members) {
    if (m.kind !== "session" && m.baseKind && m.baseId) at(m.baseKind, m.baseId, m.dir ?? "");
    else if (m.kind === "worktree" && m.baseId) at("worktree", m.baseId, "");
  }
  return [...out.values()];
}

export function placeLabel(p: Place): string {
  const root = p.baseKind === "worktree" ? worktreeName(p.baseId) : `${projectName(p.baseId)} · project root`;
  return p.dir ? `${root} ${placeName(p.baseKind, p.baseId, p.dir)}` : root;
}

export function SpaceTerminalDialog({
  api,
  spaceId,
  placeInGroup,
  onClose,
}: {
  api: ApiInstance;
  spaceId: string;
  placeInGroup?: string;
  onClose: () => void;
}) {
  const space = useSpacesStore((s) => s.spaces.find((x) => x.id === spaceId));
  const sessions = useServerStore((s) => s.sessions);
  const places = space ? spacePlaces(space, sessions) : [];
  const [picked, setPicked] = useState<string | null>(() => {
    const tab = getFocusedTab(spaceRef(spaceId));
    const s = tab?.kind === "agent" ? useServerStore.getState().sessions.find((x) => x.id === tab.sessionId) : undefined;
    if (!s) return null;
    return placeKey(s.worktreeId ? "worktree" : "project", s.worktreeId ?? s.projectId ?? "", s.dir ?? "");
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const place = places.find((p) => p.key === picked) ?? places[0];
  const name = space?.name ?? "this space";

  async function open() {
    if (!place || busy) return;
    setBusy(true);
    setError(null);
    const dir = place.dir ? { dir: place.dir } : {};
    try {
      const session =
        place.baseKind === "worktree"
          ? await api.createSession({ worktreeId: place.baseId, modeId: null, type: "terminal", useTmux: true, ...dir })
          : await api.createDirectSession({ target: "direct", projectId: place.baseId, type: "terminal", useTmux: true, ...dir });
      useServerStore.getState().applySessionCreated(session);
      showTabInSpace(spaceId, terminalTab(session.id), placeInGroup);
      onClose();
      // Shows the space (when another page is up) with the new tab active, even before its layout has loaded.
      openAgent(session.id, { inSpace: spaceId });
    } catch {
      setError("Couldn't open the terminal. Try again.");
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={`New terminal in ${name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
          {places.length ? (
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void open()}>
              Open terminal
            </button>
          ) : null}
        </>
      }
    >
      {places.length === 0 ? (
        <p className="space-hint">Add an agent first: a terminal runs in a real place, and this space has none yet.</p>
      ) : (
        <>
          <div className="field-label">Runs in</div>
          <div className="space-places" role="radiogroup" aria-label="Runs in">
            {places.map((p) => (
              <label key={p.key} className="space-check">
                <input type="radio" name="space-place" checked={p.key === place?.key} onChange={() => setPicked(p.key)} />
                <span>{placeLabel(p)}</span>
                {p.agents.length ? <span className="space-hint">open · {p.agents.join(", ")}</span> : null}
              </label>
            ))}
          </div>
          <p className="space-hint">
            A terminal always belongs to a real place: its shell starts in that checkout and folder, and it shows there too. {name}{" "}
            only shows it.
          </p>
        </>
      )}
      {error ? <div className="dialog-error" role="alert">{error}</div> : null}
    </Dialog>
  );
}
