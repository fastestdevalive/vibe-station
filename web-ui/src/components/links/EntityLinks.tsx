import { useEffect, type MouseEvent, type ReactNode } from "react";
import { EntityChipIcon } from "./EntityIcon";
import { LinkChip } from "./LinkChip";
import type { ChipKind } from "@/lib/links/chipKind";
import { entityHref } from "@/lib/links/classifyLink";
import { entityLabel, useEntity, type EntityRef } from "@/lib/links/entity";
import { dispatchLink } from "@/lib/links/linkHandlers";
import { isTauri } from "@/lib/links/openExternal";
import { reactText } from "@/lib/reactText";
import { requestRefs, useConfirmedCommit, useForge } from "@/lib/links/refStore";
import type { EntityKind, LinkContext, LinkTarget } from "@/lib/links/types";

/**
 * Mentions that are only CANDIDATES in the text (`vst://session|worktree|project|commit|ref`): each component
 * renders its children unchanged until the target is confirmed, then an anchor.
 */
interface Props {
  ctx: LinkContext;
  children: ReactNode;
}

/** A chip that opens `target` in the app. */
export function AppAnchor({ target, kind, leading, fileName, href, title, ctx, children }: Props & { target: LinkTarget; kind: ChipKind; leading?: ReactNode; fileName?: string; href: string; title: string }) {
  const onClick = (ev: MouseEvent<HTMLAnchorElement>) => {
    ev.preventDefault();
    dispatchLink(target, ctx, ev.nativeEvent);
  };
  // `vst://` means nothing to the browser: a middle click opens in the app too, as on file links.
  const onAuxClick = (ev: MouseEvent<HTMLAnchorElement>) => {
    if (ev.button === 1) onClick(ev);
  };
  return (
    <LinkChip kind={kind} leading={leading} fileName={fileName} href={href} className="md-path-link md-entity-link" title={title} onClick={onClick} onAuxClick={onAuxClick}>
      {children}
    </LinkChip>
  );
}

const ENTITY_NOUN: Record<EntityKind, string> = { session: "Session", worktree: "Worktree", project: "Project" };

/** The chip of a known session / worktree / project: its icon and `children`, or its name when there are none. */
export function EntityChip({ entity, ctx, children }: { entity: EntityRef; ctx: LinkContext; children?: ReactNode }) {
  const { kind, record } = entity;
  const label = entityLabel(entity);
  return (
    <AppAnchor
      target={{ kind, id: record.id }}
      kind={kind}
      leading={entity.kind === "worktree" ? undefined : <EntityChipIcon entity={entity} />}
      href={entityHref(kind, record.id)}
      title={`${ENTITY_NOUN[kind]} ${label} (${record.id})`}
      ctx={ctx}
    >
      {children ?? <span className="link-chip__name">{label}</span>}
    </AppAnchor>
  );
}

/**
 * A session / worktree / project id: a link once the id is known to the server store. Needs no `ctx.api`.
 * Where `ctx.entityNames` is set, a bare id reads as the entity's name; link text the author wrote stays.
 */
export function EntityLink({ kind, id, ctx, children }: Props & { kind: EntityKind; id: string }) {
  const entity = useEntity(kind, id);
  if (!entity) return <>{children}</>;
  const named = ctx.entityNames && reactText(children) === id;
  return (
    <EntityChip entity={entity} ctx={ctx}>
      {named ? undefined : children}
    </EntityChip>
  );
}

/**
 * A commit mention: plain text until the daemon confirms the sha is a commit of this context's repo
 * (`resolve-refs`, requested from an effect and batched by `refStore`), then an anchor to its diff.
 */
export function CommitLink({ sha, ctx, children }: Props & { sha: string }) {
  const { api, contextId, scope } = ctx;
  const full = useConfirmedCommit(scope, contextId, sha);
  useEffect(() => {
    if (api && contextId) requestRefs(api, contextId, scope, [sha]);
  }, [api, contextId, scope, sha]);
  if (!full) return <>{children}</>;
  return (
    <AppAnchor target={{ kind: "commit", sha: full }} kind="commit" href={`vst://commit?sha=${full}`} title={`Commit ${full.slice(0, 12)}`} ctx={ctx}>
      {children}
    </AppAnchor>
  );
}

/** `https://…` forge URLs only; anything else (or credentials in the URL) yields no link. */
function forgeIssueUrl(forge: { provider: string; webUrl: string } | undefined, n: number): string | null {
  if (!forge || !forge.webUrl.startsWith("https://")) return null;
  try {
    const u = new URL(forge.webUrl);
    if (u.protocol !== "https:" || u.username || u.password) return null;
  } catch {
    return null;
  }
  const base = forge.webUrl.replace(/\/+$/, "");
  return forge.provider === "gitlab" ? `${base}/-/issues/${n}` : `${base}/issues/${n}`;
}

/**
 * `#123`: plain text unless the repo has a known GitHub/GitLab remote; then a real `<a href>` to the
 * forge issue page (the forge redirects a PR number to the pull request). Browser: new tab natively.
 */
export function ForgeRefLink({ number, ctx, children }: Props & { number: number }) {
  const { api, contextId, scope } = ctx;
  const forge = useForge(scope, contextId);
  useEffect(() => {
    if (api && contextId) requestRefs(api, contextId, scope, [], { forge: true });
  }, [api, contextId, scope]);
  const url = forgeIssueUrl(forge, number);
  if (!url) return <>{children}</>;
  const inTauri = isTauri();
  const onClick = (ev: MouseEvent<HTMLAnchorElement>) => {
    if (!inTauri) return; // browser: native new-tab navigation, popup-blocker safe
    ev.preventDefault();
    dispatchLink({ kind: "external", url }, ctx, ev.nativeEvent);
  };
  return (
    <LinkChip
      kind="pr"
      href={url}
      className="md-entity-link"
      title={url}
      target={inTauri ? undefined : "_blank"}
      rel={inTauri ? undefined : "noopener noreferrer"}
      onClick={onClick}
    >
      {children}
    </LinkChip>
  );
}
