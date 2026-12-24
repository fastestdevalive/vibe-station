import { useState } from "react";
import { FileText, Image as ImageIcon } from "lucide-react";
import type { CommentTarget } from "@/api/types";
import { thumbCrop, type Size } from "./thumbCrop";
import type { PictureUrl } from "./types";
import { usePictureSrc } from "./usePictureSrc";
import "./base.css";

/** The saved picture around the commented spot, or a glyph when there is none. */
export function CommentThumb({ pictureId, pictureUrl, target }: { pictureId?: string; pictureUrl?: PictureUrl; target: CommentTarget }) {
  const src = usePictureSrc(pictureId ? pictureUrl?.(pictureId) : undefined);
  const [size, setSize] = useState<Size>();
  if (src) {
    const crop = size && thumbCrop(target, size);
    const pct = (v: number) => `${(v / crop!.side) * 100}%`;
    return (
      <span className="cm-th">
        <img
          src={src}
          alt=""
          onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          style={crop ? { width: pct(size.w), height: pct(size.h), left: pct(-crop.x), top: pct(-crop.y) } : undefined}
        />
      </span>
    );
  }
  const Icon = target.kind === "text" ? FileText : ImageIcon;
  return (
    <span className="cm-th cm-th--none" aria-hidden="true">
      <Icon size={14} />
    </span>
  );
}
