import type { ReactNode } from "react";
import { ExternalLink, Eye, FileVideo } from "lucide-react";
import type { VideoFailure } from "./useVideoSrc";
import { formatBytes } from "./videoFormat";

/** Same text as a chat image outside the root that is not a registered artifact (`ChatImage` REASON_TEXT.notArtifact). */
export const VIDEO_NOT_ARTIFACT_TEXT = "Not shown — run `vst artifact add <path>`";

interface CaptionProps {
  name: string;
  path: string;
  label?: ReactNode;
  /** Open-in-new-tab target. Only ever the direct file URL, never a ticket. */
  href: string | null;
  onOpenFile?: () => void;
  size?: number | null;
  children?: ReactNode;
}

export function VideoCaption({ name, path, label, href, onOpenFile, size, children }: CaptionProps) {
  return (
    // `cm-bar`: the toggle's word "Comment" hides when the row gets narrow.
    <span className={`video-player__caption${children ? " cm-bar" : ""}`}>
      <FileVideo size={14} aria-hidden />
      <span className="video-player__name" title={path}>{label ?? name}</span>
      {size != null ? <span>{formatBytes(size)}</span> : null}
      {children}
      {onOpenFile ? (
        <button type="button" className="video-player__ghost" aria-label="Open in preview" title="Open in preview" onClick={onOpenFile}>
          <Eye size={14} aria-hidden />
        </button>
      ) : null}
      {href ? (
        <a className="video-player__ghost" aria-label="Open in new tab" title="Open in new tab" href={href} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={14} aria-hidden />
        </a>
      ) : null}
    </span>
  );
}

interface FailedProps extends CaptionProps {
  failure: VideoFailure;
  onRetry: () => void;
}

/** What the player's element says while it holds the failed card. */
export function failedCardAttrs(failure: VideoFailure, name: string, path: string) {
  return failure.notArtifact
    ? { "aria-label": `${name}: ${VIDEO_NOT_ARTIFACT_TEXT}`, title: path.slice(0, 200) }
    : { "aria-label": `Video ${name} can't be played` };
}

/** Unplayable / not-an-artifact: the same card, the screen carries the message. */
export function VideoFailedCard({ failure, onRetry, ...caption }: FailedProps) {
  const retry = <button type="button" className="video-player__ghost video-player__ghost--text" onClick={onRetry}>Retry</button>;
  if (failure.notArtifact) {
    return (
      <>
        <span className="video-player__screen video-player__screen--msg">{VIDEO_NOT_ARTIFACT_TEXT}</span>
        <span className="video-player__caption">
          <FileVideo size={14} aria-hidden />
          <span className="video-player__name">{caption.label ?? caption.name}</span>
          {retry}
          {caption.children}
        </span>
      </>
    );
  }
  return (
    <>
      <span className="video-player__screen video-player__screen--msg">Can't play this video</span>
      {/* One way out besides Retry: the in-app file when we can, else the raw file. */}
      <VideoCaption {...caption} href={caption.onOpenFile ? null : caption.href} size={failure.size}>
        {failure.retry ? retry : null}
        {caption.children}
      </VideoCaption>
    </>
  );
}
