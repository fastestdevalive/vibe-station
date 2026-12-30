import { useState } from "react";
import { GitBranch } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { NewSpaceMember } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { Dialog } from "@/components/dialogs/Dialog";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { PlacedName } from "@/components/shared/PlacedName";
import { useIsMobile } from "@/hooks/useIsMobile";
import { usePlaceNames } from "@/hooks/usePlaceLabel";
import { listPlace, placeText } from "@/lib/placeLabel";
import { sessionLabel, worktreeLabel } from "@/lib/sessionLabel";
import { coveringMember } from "@/lib/spaceMembership";
import { useSpacesStore } from "@/store/spacesStore";
import { addToSpace } from "./spaceActions";
import { orderedSpaces, projectName, sessionPlace } from "./spaceData";
import "@/styles/spaces.css";

const MAX_ROWS = 30;

/** Search agents and worktrees in every project; Enter adds the top match. */
export function AddAgentsDialog({ api, spaceId, onClose }: { api: ApiInstance; spaceId: string; onClose: () => void }) {
  const spaces = useSpacesStore((s) => s.spaces);
  const order = useWorkspaceStore((s) => s.sortOrders.spaces);
  const sessions = useServerStore((s) => s.sessions);
  const worktrees = useServerStore((s) => s.worktrees);
  const names = usePlaceNames();
  const phone = useIsMobile();
  const [target, setTarget] = useState(spaceId);
  const [query, setQuery] = useState("");
  const space = spaces.find((s) => s.id === target);

  const items = [
    ...sessions
      .filter((s) => s.type === "agent" && !s.supersededBy && !s.archivedAt && s.state !== "drafting")
      .map((s) => ({
        key: s.id,
        lives: phone ? null : listPlace(s, sessions, names),
        place: sessionPlace(s),
        member: { kind: "session", sessionId: s.id } as NewSpaceMember,
        name: sessionLabel(s),
        icon: <SessionHarnessIcon session={s} size={14} />,
      }))
      .map((i) => ({ ...i, sub: i.lives ? projectName(sessions.find((s) => s.id === i.key)?.projectId) : i.place })),
    ...worktrees.map((w) => ({
      key: w.id,
      lives: null,
      place: "",
      member: { kind: "worktree", baseKind: "worktree", baseId: w.id } as NewSpaceMember,
      name: worktreeLabel(w),
      sub: `${projectName(w.projectId)} · worktree · all its agents`,
      icon: <GitBranch size={14} aria-hidden />,
    })),
  ];
  const q = query.trim().toLowerCase();
  const rows = items
    .filter((i) => !q || `${i.lives ? `${placeText(i.lives)} / ` : ""}${i.name} ${i.sub} ${i.place}`.toLowerCase().includes(q))
    .slice(0, MAX_ROWS)
    .map((i) => ({ ...i, added: !!space && !!coveringMember(space, i.member, sessions) }));

  const add = (member: NewSpaceMember) => void addToSpace(api, target, member);

  return (
    <Dialog
      open
      title="Add agents"
      onClose={onClose}
      footer={
        <button type="button" className="btn btn--primary" onClick={onClose}>
          Done
        </button>
      }
    >
      <label className="space-add-to">
        Add to
        <select className="input" aria-label="Space" value={target} onChange={(e) => setTarget(e.target.value)}>
          {orderedSpaces(spaces, order).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <input
        className="input"
        data-autofocus
        aria-label="Search agents and worktrees"
        placeholder="Search agents and worktrees in every project"
        autoComplete="off"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing || !q) return;
          e.preventDefault();
          const top = rows.find((r) => !r.added);
          if (top) add(top.member);
          setQuery("");
        }}
      />
      <div className="space-results">
        {rows.map((r) => (
          <button key={r.key} type="button" className="space-result" onClick={() => !r.added && add(r.member)}>
            {r.icon}
            <span className="space-result__name">
              <PlacedName place={r.lives}>{r.name}</PlacedName>
            </span>
            <span className="space-result__sub">{r.sub}</span>
            <span className={`space-result__state${r.added ? " space-result__state--added" : ""}`}>{r.added ? "Added" : "Add"}</span>
          </button>
        ))}
        {rows.length === 0 ? <p className="space-hint">Nothing matches.</p> : null}
      </div>
      <p className="space-hint">Enter adds the top match · click adds any · Esc closes</p>
    </Dialog>
  );
}
