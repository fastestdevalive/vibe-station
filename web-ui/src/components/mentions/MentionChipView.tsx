import type { Mention } from "@/api/types";
import { EntityIcon } from "@/components/links/EntityIcon";
import { useEntity } from "@/lib/links/entity";
import { mentionKindDef } from "./kinds";

export interface MentionChipViewProps {
  mention: Mention;
}

export function MentionChipView({ mention }: MentionChipViewProps) {
  const def = mentionKindDef(mention.kind);
  const entity = useEntity(def.entity, mention.id);
  const Icon = def.Icon;
  const title = mention.kind === "file" ? mention.id : mention.label;

  return (
    <span
      className="chat-mention-chip"
      title={title}
      data-kind={mention.kind}
      data-mention-id={mention.id}
    >
      {entity ? <EntityIcon entity={entity} size={12} /> : <Icon size={12} aria-hidden />}
      <span className="chat-mention-chip__label">{mention.label}</span>
    </span>
  );
}
