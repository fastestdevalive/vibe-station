import { File, FileText, Film, Folder, GitBranch, GitCommit, GitPullRequest, Globe, Mail, Package, Phone } from "lucide-react";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { isTextLikeFile } from "@/lib/fileKind";
import { chipHueGroup, isExternalChip, splitLabelRange, type ChipKind } from "@/lib/links/chipKind";
import "./linkChip.css";

interface LinkChipProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "children"> {
  kind: ChipKind;
  /** The label, always rendered as given (selection, find marks, streaming spans keep working). */
  children?: ReactNode;
  /** File name used only to pick the lined-page vs plain-page icon. */
  fileName?: string;
  /** Replaces the kind icon (a session's or project's own icon). */
  leading?: ReactNode;
  /** Extra class hooks (`md-path-link`, `md-entity-link`) kept for tests and selectors. */
  className?: string;
}

function KindIcon({ kind, fileName }: { kind: ChipKind; fileName?: string }) {
  const p = { size: "1.05em", strokeWidth: 1.5 } as const;
  switch (kind) {
    case "file": return fileName && isTextLikeFile(fileName) ? <FileText {...p} /> : <File {...p} />;
    case "folder": return <Folder {...p} fill="currentColor" fillOpacity={0.18} />;
    case "video": return <Film {...p} />;
    case "artifact": return <Package {...p} />;
    case "commit": return <GitCommit {...p} />;
    case "worktree": return <GitBranch {...p} />;
    case "pr": return <GitPullRequest {...p} />;
    case "web": return <Globe {...p} />;
    case "email": return <Mail {...p} />;
    case "phone": return <Phone {...p} />;
    case "session":
    case "project": return null; // always `leading`
  }
}

/** Mute a trailing `:31–48` on a plain-text FILE label without changing its text content (other kinds: `localhost:3000`, `…#12:` are not line ranges). */
function labelWithRange(children: ReactNode): ReactNode {
  if (typeof children !== "string") return children;
  const { name, range } = splitLabelRange(children);
  return range ? (
    <>
      <span className="link-chip__name">{name}</span>
      <span className="link-chip__range">{range}</span>
    </>
  ) : (
    <span className="link-chip__name">{children}</span>
  );
}

/**
 * The one look for every agent link (icon + label pill; the bare variant in dense tool rows is chosen by CSS
 * ancestor selectors). Behaviour (click, href, target) comes from the caller via anchor props.
 */
export function LinkChip({ kind, children, fileName, leading, className, ...anchor }: LinkChipProps) {
  const hue = chipHueGroup(kind);
  const cls = ["link-chip", className ?? ""].filter(Boolean).join(" ");
  return (
    <a {...anchor} className={cls} data-chip-kind={kind} data-chip-hue={hue ?? "none"}>
      <span className="link-chip__icon" aria-hidden="true">
        {leading ?? <KindIcon kind={kind} fileName={fileName} />}
      </span>
      <span className="link-chip__label">{kind === "file" ? labelWithRange(children) : children}</span>
      {isExternalChip(kind) ? (
        <span className="link-chip__ext" aria-hidden="true">
          ↗
        </span>
      ) : null}
    </a>
  );
}
