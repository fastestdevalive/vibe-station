import { useState } from "react";
import { Bot, Check, Plus } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { NewSpaceMember } from "@/api/types";
import { openAppDialog } from "@/lib/appDialogs";
import { coveringMember } from "@/lib/spaceMembership";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useSpacesStore } from "@/store/spacesStore";
import { addAgentsToSpace, addToSpace } from "./spaceActions";
import { memberName, orderedSpaces, plural, ruleAgentIds } from "./spaceData";
import { SpaceIcon } from "./SpaceIcon";
import "@/styles/spaces.css";

/**
 * "Add to space" rows, drawn inside the caller's menu box. `agentIds` (worktree/folder members) offers "Just its N
 * agents"; by default they are the agents there now.
 */
export function AddToSpaceMenu({
  api,
  member,
  agentIds,
  onClose,
}: {
  api: ApiInstance;
  member: NewSpaceMember;
  agentIds?: string[];
  onClose: () => void;
}) {
  const spaces = useSpacesStore((s) => s.spaces);
  const order = useWorkspaceStore((s) => s.sortOrders.spaces);
  const sessions = useServerStore((s) => s.sessions);
  const [justAgents, setJustAgents] = useState(false);
  const rule = member.kind !== "session";
  const ids = rule ? (agentIds ?? ruleAgentIds(member, sessions)) : [];
  const name = memberName(member);
  const caption = justAgents
    ? `Add ${name}'s ${plural(ids.length, "agent")} to`
    : rule
      ? `Add ${member.kind} ${name} (${ids.length ? plural(ids.length, "agent") : "no agents yet"}, and new ones) to`
      : `Add ${name} to`;

  const item = (key: string, label: string, run: () => void, icon: React.ReactNode, checked?: boolean) => (
    <button
      key={key}
      type="button"
      role={checked === undefined ? "menuitem" : "menuitemcheckbox"}
      aria-checked={checked}
      className="space-menu__item"
      data-co-item
      onClick={run}
    >
      {icon}
      <span className="space-menu__label">{label}</span>
      {checked ? <Check size={14} aria-hidden /> : null}
    </button>
  );

  return (
    <div className="space-menu">
      <div className="space-menu__caption">{caption}</div>
      {orderedSpaces(spaces, order).map((space) => {
        const checked = justAgents
          ? ids.length > 0 && ids.every((id) => coveringMember(space, { kind: "session", sessionId: id }, sessions))
          : !!coveringMember(space, member, sessions);
        return item(
          space.id,
          space.name,
          () => {
            onClose();
            void (justAgents ? addAgentsToSpace(api, space.id, ids, name) : addToSpace(api, space.id, member));
          },
          <SpaceIcon space={space} size={16} />,
          checked,
        );
      })}
      {rule && ids.length && !justAgents
        ? item("just", `Just its ${plural(ids.length, "agent")}…`, () => setJustAgents(true), <Bot size={14} aria-hidden />)
        : null}
      {item(
        "new",
        "New space with it…",
        () => {
          onClose();
          openAppDialog({
            kind: "space-name",
            members: justAgents ? ids.map((sessionId) => ({ kind: "session", sessionId })) : [member],
          });
        },
        <Plus size={14} aria-hidden />,
      )}
    </div>
  );
}
