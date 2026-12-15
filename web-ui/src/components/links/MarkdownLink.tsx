import type { MouseEvent, ReactNode } from "react";
import { classifyLink, fileTargetHref } from "@/lib/links/classifyLink";
import { dispatchLink } from "@/lib/links/linkHandlers";
import { isTauri } from "@/lib/links/openExternal";
import { CommitLink, EntityLink, ForgeRefLink } from "./EntityLinks";
import type { FileTarget, LinkContext } from "@/lib/links/types";

interface MarkdownLinkProps {
  href?: string;
  children?: ReactNode;
  ctx: LinkContext;
}

/** `path:line[-end][:col]` */
function fileTitle(t: FileTarget): string {
  if (t.line === undefined) return t.path;
  return `${t.path}:${t.line}${t.endLine !== undefined ? `-${t.endLine}` : ""}${t.col !== undefined ? `:${t.col}` : ""}`;
}

/** The one anchor for every link in rendered markdown and tool text: classifies `href`, then opens it in-app. */
export function MarkdownLink({ href, children, ctx }: MarkdownLinkProps) {
  const target = classifyLink(href);

  // Candidates: plain text until the server store / daemon / forge confirms them (EntityLinks).
  if (target.kind === "session" || target.kind === "worktree") {
    return <EntityLink kind={target.kind} id={target.id} ctx={ctx}>{children}</EntityLink>;
  }
  if (target.kind === "commit") return <CommitLink sha={target.sha} ctx={ctx}>{children}</CommitLink>;
  if (target.kind === "forge-ref") return <ForgeRefLink number={target.number} ctx={ctx}>{children}</ForgeRefLink>;

  // Blocked, or a file link with nothing to open it with: plain text.
  if (target.kind === "blocked" || (target.kind === "file" && !(ctx.api && ctx.contextId))) {
    return <span className="md-link-disabled">{children}</span>;
  }

  const isFile = target.kind === "file";
  const url = isFile ? fileTargetHref(target) : target.kind === "anchor" ? `#${encodeURIComponent(target.id)}` : target.url;
  const title = isFile ? fileTitle(target) : target.kind === "anchor" ? undefined : target.url;
  // In a browser, web URLs keep native new-tab behaviour for modified / middle clicks, and mailto:/tel: stay native.
  const browserWebUrl = !isTauri() && (target.kind === "external" || target.kind === "local-dev-url");
  const browserSystemScheme = !isTauri() && target.kind === "system-scheme";

  const open = (ev: MouseEvent<HTMLAnchorElement>) => {
    ev.preventDefault();
    dispatchLink(target, ctx, ev.nativeEvent);
  };
  const onClick = (ev: MouseEvent<HTMLAnchorElement>) => {
    if (browserSystemScheme || (browserWebUrl && (ev.ctrlKey || ev.metaKey || ev.shiftKey))) return;
    open(ev);
  };
  const onAuxClick = (ev: MouseEvent<HTMLAnchorElement>) => {
    if (ev.button === 1 && !browserWebUrl) open(ev);
  };

  return (
    <a
      href={url}
      title={title}
      className={isFile ? "md-path-link" : undefined}
      target={browserWebUrl ? "_blank" : undefined}
      rel={browserWebUrl ? "noopener noreferrer" : undefined}
      onClick={onClick}
      onAuxClick={onAuxClick}
    >
      {children}
    </a>
  );
}
