import type { MouseEvent, ReactNode } from "react";
import { classifyLink, fileTargetHref } from "@/lib/links/classifyLink";
import { dispatchLink } from "@/lib/links/linkHandlers";
import { isTauri } from "@/lib/links/openExternal";
import { isVideoPath, videoLocation } from "@/lib/videoFile";
import { VideoPlayer } from "@/components/media/VideoPlayer";
import { CommentableVideo } from "@/components/media/comments/CommentableVideo";
import { OutOfParagraph } from "@/components/media/comments/OutOfParagraph";
import { useServerStore } from "@/hooks/useServerStore";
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
  if (target.kind === "session" || target.kind === "worktree" || target.kind === "project") {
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
    // ⌘/Ctrl on a localhost link is ours: the system browser, with the address rewritten for a remote page.
    const ourModified = target.kind === "local-dev-url" && (ev.ctrlKey || ev.metaKey);
    if (browserSystemScheme || (browserWebUrl && !ourModified && (ev.ctrlKey || ev.metaKey || ev.shiftKey))) return;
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
  const location = videoLocation(target.path, { root: ctx.cwd });
  const { api, contextId, scope, sessionId } = ctx;
  // Comments are a chat thing here, and a Vibe has none.
  const inVibe = useServerStore((s) => !!s.sessions.find((x) => x.id === sessionId)?.vibeId);
  // The same opener as a click on a file link: a new file tab in the base on screen.
  const onOpenFile = contextId ? () => dispatchLink(target, ctx) : undefined;
  if (api && contextId && sessionId && !inVibe && typeof api.listCommentThreads === "function") {
    return (
      <OutOfParagraph>
        <CommentableVideo variant="chat" api={api} scope={scope} scopeId={contextId} location={location} openedBy={sessionId} label={children} onOpenFile={onOpenFile} />
      </OutOfParagraph>
    );
  }
  return <VideoPlayer api={api} scopeId={contextId} scope={scope} path={location.path} absolute={location.absolute} label={children} onOpenFile={onOpenFile} />;
}
