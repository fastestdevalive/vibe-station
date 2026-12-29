import type { Mention } from "@/api/types";
import { MentionChipView } from "@/components/mentions/MentionChipView";
import { mentionKindDef } from "@/components/mentions/kinds";
import { fileChipKind } from "@/lib/links/chipKind";
import { fileTargetHref } from "@/lib/links/classifyLink";
import { useEntity } from "@/lib/links/entity";
import { AppAnchor, EntityChip } from "./EntityLinks";
import { canLink, useLinkContext } from "./LinkContextReact";

/**
 * A mention in a sent message: the same chip an agent's own references get, under the target's current name.
 * Falls back to the plain chip (name as sent) when the target is gone or there is no link context.
 */
export function MentionLink({ mention }: { mention: Mention }) {
  const ctx = useLinkContext();
  const entity = useEntity(mentionKindDef(mention.kind).entity, mention.id);
  if (ctx && entity) return <EntityChip entity={entity} ctx={ctx} />;
  if (mention.kind === "file" && canLink(ctx)) {
    const path = mention.id;
    // A mention's path is from the checkout root: the chat's folder must not be tried first.
    const fromRoot = { ...ctx, cwd: undefined, fileDir: undefined };
    return (
      <AppAnchor target={{ kind: "file", path }} kind={fileChipKind(path, {})} fileName={path} href={fileTargetHref({ path })} title={path} ctx={fromRoot}>
        {mention.label}
      </AppAnchor>
    );
  }
  return <MentionChipView mention={mention} />;
}
