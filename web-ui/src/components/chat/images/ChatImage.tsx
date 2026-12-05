import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ImageOff } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { ImageZoomOverlay } from "@/components/preview/ImageZoomOverlay";
import { getChatImageSize, pinChatImage, setCachedChatImageSize } from "./chatImageCache";
import { useChatImage, type ChatImageReason } from "./useChatImage";
import "./chatImage.css";

const REASON_TEXT: Record<ChatImageReason, string> = {
  notArtifact: "Not shown — run `vst artifact add <path>`",
  notFound: "Image not found",
  forbidden: "Image can't be shown",
  tooLarge: "Image too large or unsupported",
  unsupported: "Unsupported image address",
  decode: "Couldn't load image",
  network: "Couldn't load image",
};
/** Reasons a click can plausibly fix (the file may exist by now). */
const CAN_RETRY: ReadonlySet<ChatImageReason> = new Set(["notArtifact", "notFound", "forbidden", "network", "decode"]);

interface ChatImageProps {
  src?: string;
  alt?: string;
  api: ApiInstance | null;
  /** Worktree id, or the project id for a direct session. */
  scopeId: string | null;
  scope: FileScope;
}

/**
 * Inline image of an assistant message. All markup is `span`/`button` so it is valid inside the
 * markdown `<p>`. Never renders nothing: a failure is a labelled placeholder (see plan § Failure → reason).
 */
export function ChatImage({ src, alt, api, scopeId, scope }: ChatImageProps) {
  const img = useChatImage({ src, api, scopeId, scope });
  const [zoom, setZoom] = useState(false);
  const [broken, setBroken] = useState(false);
  // `[![alt](img)](href)`: the link owns the click, so no nested button / zoom / retry inside it.
  const host = useRef<HTMLSpanElement>(null);
  const [inLink, setInLink] = useState(false);
  useLayoutEffect(() => setInLink(host.current?.closest("a") != null), []);
  const pinKey = img.state === "ready" ? img.pinKey : undefined;
  const url = img.state === "ready" ? img.url : null;

  useEffect(() => setBroken(false), [url]);
  // The object URL must outlive this `<img>` and the zoom overlay: pin the entry of the url on screen.
  useEffect(() => (pinKey ? pinChatImage(pinKey) : undefined), [pinKey]);

  const label = alt?.trim() ? alt.trim() : "image";
  if (img.state === "loading") {
    // A remembered size reserves the final box (a virtualised row that refetches does not jump).
    const size = img.cacheKey ? getChatImageSize(img.cacheKey) : null;
    return (
      <span
        ref={host}
        className="chat-image chat-image--loading"
        role="img"
        aria-label={`Loading ${label}`}
        {...(size ? { style: { height: "auto", aspectRatio: `${size.w} / ${size.h}`, width: `min(100%, ${size.w}px)`, maxHeight: "min(480px, 70vh)" } } : {})}
      />
    );
  }
  if (img.state === "failed" || broken) {
    const reason: ChatImageReason = img.state === "failed" ? img.reason : "decode";
    return (
      <span ref={host} className="chat-image chat-image--failed" role="group" aria-label={`${label}: ${REASON_TEXT[reason]}`} title={src && !src.startsWith("data:") ? src.slice(0, 200) : undefined}>
        <ImageOff size={13} aria-hidden />
        <span className="chat-image__alt">{alt?.trim() || "Image"}</span>
        <span className="chat-image__reason">{REASON_TEXT[reason]}</span>
        {CAN_RETRY.has(reason) && !inLink ? (
          <button type="button" className="chat-image__retry" onClick={() => { setBroken(false); img.retry(); }}>
            Retry
          </button>
        ) : null}
      </span>
    );
  }
  const image = (
        <img
          src={img.url}
          alt={alt ?? ""}
          className="markdown-img"
          draggable={false}
          referrerPolicy="no-referrer"
          {...(img.w && img.h ? { width: img.w, height: img.h } : {})}
          onLoad={(e) => {
            const t = e.currentTarget;
            if (img.key && t.naturalWidth) setCachedChatImageSize(img.key, t.naturalWidth, t.naturalHeight);
          }}
          onError={() => setBroken(true)}
        />
  );
  if (inLink) return <span ref={host} className="chat-image chat-image--ready">{image}</span>;
  return (
    <span ref={host} className="chat-image chat-image--ready">
      <button type="button" className="chat-image__btn" aria-label={`Open image: ${label}`} onClick={() => setZoom(true)}>
        {image}
      </button>
      <ImageZoomOverlay src={zoom ? img.url : null} alt={alt} onClose={() => setZoom(false)} />
    </span>
  );
}
