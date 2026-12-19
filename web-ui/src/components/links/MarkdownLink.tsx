import type { MouseEvent, ReactNode } from "react";
import { classifyLink, fileTargetHref } from "@/lib/links/classifyLink";
import { dispatchLink } from "@/lib/links/linkHandlers";
import { isTauri } from "@/lib/links/openExternal";
import { isVideoPath } from "@/lib/videoFile";
import { VideoPlayer } from "@/components/media/VideoPlayer";
import { useWorkspaceStore } from "@/hooks/useStore";
import { chipKindForTarget, lineRangeText } from "@/lib/links/chipKind";
import { LinkChip } from "./LinkChip";
import { CommitLink, EntityLink, ForgeRefLink } from "./EntityLinks";
import type { FileTarget, LinkContext } from "@/lib/links/types";

interface MarkdownLinkProps {
  href?: string;
  children?: ReactNode;
  ctx: LinkContext;
}

/** Hover title: the full path plus its line range. */
function fileTitle(t: FileTarget): string {
  return `${t.path}${lineRangeText(t)}`;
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

  // A video file the agent linked plays inline instead of opening as a file chip.
  if (target.kind === "file" && ctx.api && ctx.contextId && isVideoPath(target.path)) {
    return <LinkedVideo target={target} ctx={ctx}>{children}</LinkedVideo>;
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

  const chipKind = chipKindForTarget(target, { cwd: ctx.cwd });
  if (chipKind) {
    return (
      <LinkChip
        kind={chipKind}
        href={url}
        title={title}
        fileName={isFile ? target.path : undefined}
        className={isFile ? "md-path-link" : undefined}
        target={browserWebUrl ? "_blank" : undefined}
        rel={browserWebUrl ? "noopener noreferrer" : undefined}
        onClick={onClick}
        onAuxClick={onAuxClick}
      >
        {children}
      </LinkChip>
    );
  }

  // #anchor links and other system schemes stay plain styled links.
  return (
    <a href={url} title={title} onClick={onClick} onAuxClick={onAuxClick}>
      {children}
    </a>
  );
}

/** Inline player for a linked video. Absolute paths under the session cwd are root-relative; others ride as absolute. */
function LinkedVideo({ target, ctx, children }: { target: FileTarget; ctx: LinkContext; children?: ReactNode }) {
  const cwd = ctx.cwd?.replace(/\/+$/, "");
  const underCwd = !!cwd && target.path.startsWith(`${cwd}/`);
  const path = underCwd ? target.path.slice(cwd.length + 1) : target.path;
  const absolute = target.path.startsWith("/") && !underCwd;
  const contextId = ctx.contextId;
  return (
    <VideoPlayer
      api={ctx.api}
      scopeId={contextId}
      scope={ctx.scope}
      path={path}
      absolute={absolute}
      label={children}
      onOpenFile={contextId ? () => useWorkspaceStore.getState().openFileTabNew(contextId, path) : undefined}
    />
  );
}
