import { useState, type ReactNode } from "react";
import { FileText, Folder, GitBranch, SquareTerminal } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { NewSpaceMember, Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { Dialog } from "@/components/dialogs/Dialog";
import type { BaseRef } from "@/lib/baseLayout";
import { openBase } from "@/lib/baseRoutes";
import { sessionLabel } from "@/lib/sessionLabel";
import { defaultSpaceName, snapshotLayout, snapshotMembers } from "@/lib/spaceSnapshot";
import { showToast } from "@/lib/toast";
import { getBaseView, getBaseWindow, getFocusedTab } from "@/store/baseLayoutStore";
import { createSpace, spaceRef } from "./spaceActions";
import { getSessions, getSpaceById, memberName, placeName, plural, projectName } from "./spaceData";
import { SpaceFields } from "./SpaceFields";
import "@/styles/spaces.css";

/** The layout on screen as it was when the dialog opened. */
function takeSnapshot(base: BaseRef) {
  const view = getBaseView(base);
  if (!view) return null;
  const sessions = getSessions();
  const from = base.kind === "space" ? (getSpaceById(base.id) ?? null) : null;
  const snap = snapshotLayout(view, sessions, from, getBaseWindow(base).active);
  const focused = getFocusedTab(base);
  const agent = focused?.kind === "agent" ? sessions.find((s) => s.id === focused.sessionId) : undefined;
  const place = base.kind === "space" ? "Space" : placeName(base.kind, base.id, base.dir);
  const name = defaultSpaceName(agent ? sessionLabel(agent) : null, place, from?.name ?? null);
  return { snap, sessions, from, place, name };
}

function Chip({ icon, children, title }: { icon: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span className="space-chip" title={title}>
      {icon}
      {children}
    </span>
  );
}

export function SaveSpaceDialog({ api, base, onClose }: { api: ApiInstance; base: BaseRef; onClose: () => void }) {
  const [taken] = useState(() => takeSnapshot(base));
  const [name, setName] = useState(taken?.name ?? "");
  const [icon, setIcon] = useState(taken?.from?.icon ?? "");
  const [wholeFolder, setWholeFolder] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!taken) {
    return (
      <Dialog open title="Save as space" onClose={onClose}>
        <p className="space-hint">The layout is still loading.</p>
      </Dialog>
    );
  }
  const { snap, sessions, from, place } = taken;
  const folderDir = !from && (base.kind === "project" || base.kind === "worktree") ? base.dir : "";

  async function save() {
    const next = name.trim();
    if (!next || busy) return;
    setBusy(true);
    setError(null);
    const folder: NewSpaceMember | null =
      wholeFolder && folderDir ? { kind: "folder", baseKind: base.kind as "project" | "worktree", baseId: base.id, dir: folderDir } : null;
    try {
      const made = await createSpace(api, {
        name: next,
        ...(icon ? { icon } : {}),
        members: snapshotMembers(snap, sessions, folder),
        layout: snap.layout,
      });
      openBase(spaceRef(made.id));
      const splits = snap.splits > 1 ? `, ${snap.splits} splits` : "";
      showToast(
        `Saved ${next}: ${plural(snap.agentIds.length, "agent")}${splits}. It's on the rail and in the sidebar. Drag more agents onto it any time.`,
      );
      onClose();
    } catch {
      setError("Couldn't save the space. Try again.");
      setBusy(false);
    }
  }

  const agents = snap.agentIds.flatMap((id): Session[] => sessions.filter((s) => s.id === id));
  const terminals = snap.terminalIds.flatMap((id): Session[] => sessions.filter((s) => s.id === id));
  const checkout = base.kind === "worktree" ? placeName("worktree", base.id) : projectName(base.id);

  return (
    <Dialog
      open
      title="Save as space"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            Save space
          </button>
        </>
      }
    >
      <SpaceFields name={name} icon={icon} onName={setName} onIcon={setIcon} onSubmit={() => void save()} />
      <div className="space-field">
        <span className="field-label">It keeps</span>
        <div className="space-chips">
          {snap.rules.map((r) => (
            <Chip
              key={`${r.kind}:${r.baseId}:${r.dir ?? ""}`}
              icon={r.kind === "folder" ? <Folder size={12} /> : <GitBranch size={12} />}
              title="Agents started there later join"
            >
              {memberName(r)} · whole {r.kind}
            </Chip>
          ))}
          {agents.map((s) => (
            <Chip key={s.id} icon={<SessionHarnessIcon session={s} size={12} />}>
              {sessionLabel(s)}
            </Chip>
          ))}
          {terminals.map((s) => (
            <Chip key={s.id} icon={<SquareTerminal size={12} />}>
              Terminal · {placeName(s.worktreeId ? "worktree" : "project", s.worktreeId ?? s.projectId ?? undefined, s.dir ?? "")}
            </Chip>
          ))}
          {snap.content.map((t) => (
            <Chip key={t.id} icon={<FileText size={12} />}>
              {"path" in t && typeof t.path === "string" ? t.path.split("/").pop() : t.kind}
            </Chip>
          ))}
        </div>
      </div>
      <p className="space-hint">
        {snap.splits > 1 ? `The ${snap.splits} splits keep their arrangement. ` : ""}
        {snap.content.length
          ? `${plural(snap.content.length, "open file")} ${snap.content.length > 1 ? "come" : "comes"} along, still read from ${from ? "their checkouts" : checkout}. `
          : ""}
        {snap.hiddenAgents ? `${plural(snap.hiddenAgents, "hidden agent")} ${snap.hiddenAgents > 1 ? "are" : "is"} left out. ` : ""}
        {from ? "" : `${place} keeps its own layout: this is a copy. `}
        It shows in the sidebar and on the rail.
      </p>
      {folderDir ? (
        <label className="space-check">
          <input type="checkbox" checked={wholeFolder} onChange={(e) => setWholeFolder(e.target.checked)} />
          Add the whole folder /{folderDir}: agents started there later join too
        </label>
      ) : null}
      {error ? <div className="dialog-error" role="alert">{error}</div> : null}
    </Dialog>
  );
}
