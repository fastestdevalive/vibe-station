import type { ReactNode } from "react";
import { Download, ExternalLink, FileVideo } from "lucide-react";
import { apiFetch } from "@/api/client";
import { showToast } from "@/lib/toast";
import type { VideoFailure, VideoSrcMode } from "./useVideoSrc";
import { formatBytes } from "./videoFormat";

/** Same text as a chat image outside the root that is not a registered artifact (`ChatImage` REASON_TEXT.notArtifact). */
export const VIDEO_NOT_ARTIFACT_TEXT = "Not shown — run `vst artifact add <path>`";

interface CaptionProps {
  name: string;
  path: string;
  label?: ReactNode;
  /** The file route. Only ever the direct URL, never a ticket. */
  downloadUrl: string | null;
  mode: VideoSrcMode;
  onOpenFile?: () => void;
  size?: number | null;
  children?: ReactNode;
}

/** A token can't ride on a link (desktop app), so there the file is fetched first and saved from memory. */
async function saveWithToken(url: string, name: string) {
  try {
    const res = await apiFetch(url);
    if (!res.ok) throw new Error(String(res.status));
    const blobUrl = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = name;
    link.click();
    // The download reads the URL after the click returns.
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  } catch {
    showToast("Couldn't download the video.");
  }
}

function DownloadButton({ url, mode, name }: { url: string; mode: VideoSrcMode; name: string }) {
  const props = { className: "video-player__ghost", "aria-label": "Download", title: "Download" };
  const icon = <Download size={14} aria-hidden />;
  return mode === "direct" ? (
    <a {...props} href={url} download={name}>
      {icon}
    </a>
  ) : (
    <button {...props} type="button" onClick={() => void saveWithToken(url, name)}>
      {icon}
    </button>
  );
}

export function VideoCaption({ name, path, label, downloadUrl, mode, onOpenFile, size, children }: CaptionProps) {
  return (
    // `cm-bar`: the toggle's word "Comment" hides when the row gets narrow.
    <span className={`video-player__caption${children ? " cm-bar" : ""}`}>
      <FileVideo size={14} aria-hidden />
      <span className="video-player__name" title={path}>{label ?? name}</span>
      {size != null ? <span>{formatBytes(size)}</span> : null}
      {children}
      {onOpenFile ? (
        <button type="button" className="video-player__ghost" aria-label="Open in new tab" title="Open in new tab" onClick={onOpenFile}>
          <ExternalLink size={14} aria-hidden />
        </button>
      ) : null}
      {downloadUrl ? <DownloadButton url={downloadUrl} mode={mode} name={name} /> : null}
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
      <VideoCaption {...caption} size={failure.size}>
        {failure.retry ? retry : null}
        {caption.children}
      </VideoCaption>
    </>
  );
}
