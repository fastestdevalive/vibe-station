import type { ReactNode } from "react";
import type { PrStatus } from "@/api/types";
import { badgeFor, type StatusBadgeSpec } from "@/lib/statusBadge";
import { resolveStatusClass } from "@/lib/statusColor";
import type { WorktreeRolledUpStatus } from "@/lib/worktreeStatus";
import "@/styles/status-badge.css";

/** What sits behind the badge (picks the 2px cutout colour). */
export type BadgeSurface = "sidebar" | "hover" | "selected" | "tab" | "tab-active" | "rail" | "menu" | "card";

export interface StatusBadgeProps {
  status: WorktreeRolledUpStatus;
  pr?: PrStatus | null;
  /** Rail tiles: number of places needing you (`!N`). */
  count?: number;
  /** Names of the agents behind a rolled-up `working` (title/aria), as `StatusDot.detail`. */
  detail?: string;
  /** Leading icon size in px. */
  size: number;
  surface: BadgeSurface;
  /** The leading icon the badge sits on. */
  children: ReactNode;
}

/** Icons from this size up are tiles: 14px badge, and the only place a count is drawn. */
const TILE_SIZE = 28;

/**
 * The status badge on the bottom-right of a leading icon (`badgeFor` decides what is drawn). The wrapper is
 * always rendered, so a badge appearing never remounts the icon. `done` without an open/merged PR draws no
 * badge: the row shows `<DoneTag />` next to its name.
 */
export function StatusBadge({ status, pr = null, count, detail, size, surface, children }: StatusBadgeProps) {
  const spec = badgeFor(status, pr);
  const tile = size >= TILE_SIZE;
  // A muted `done` is the tag alone; with a PR the icon also carries the PR-coloured dot.
  const drawn = spec && !(spec.shape === "done" && spec.tone === "muted") ? spec : null;

  let label = "";
  // Only information the row's own title cannot know gets a tooltip, so it is never shadowed for nothing.
  let title: string | undefined;
  if (drawn) {
    if (drawn.shape === "done" || drawn.shape === "exited") {
      label = drawn.tone === "muted" ? status : `${status}, PR ${pr?.state}`;
    } else {
      label = resolveStatusClass(status, pr) ?? status;
    }
    if (drawn.shape === "spinner" && detail) label = `${label}: ${detail}`;
    const extra = drawn.shape === "spinner" && detail ? label : null;
    if (pr?.error) title = `${label} · PR: ${pr.error}`;
    else if (extra) title = extra;
  }

  return (
    <span className={`rg rg--${surface}${tile ? " rg--tile" : ""}`} style={{ minWidth: size, minHeight: size }} title={title}>
      {children}
      {drawn ? <Badge spec={drawn} label={label} count={tile ? count : undefined} /> : null}
    </span>
  );
}

function Badge({ spec, label, count }: { spec: StatusBadgeSpec; label: string; count?: number }) {
  const { shape, tone } = spec;
  const many = shape === "alert" && count !== undefined && count > 1;
  return (
    <span
      className={`bg2 bg2--${shape} bg2--${tone}${many ? " bg2--count" : ""}`}
      role="img"
      aria-label={many ? `status: ${label}, ${count} need you` : `status: ${label}`}
    >
      {shape === "alert" ? `!${many ? count : ""}` : null}
      {shape === "starting" ? "◐" : null}
      {shape === "exited" ? "×" : null}
      {shape === "spinner" ? (
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <circle className="bg2__track" cx="6" cy="6" r="4" />
          <circle className="bg2__arc" cx="6" cy="6" r="4" pathLength={100} />
        </svg>
      ) : null}
      {shape === "check" ? (
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path className="bg2__tick" d="M3.3 6.3l1.9 1.9 3.6-4" />
        </svg>
      ) : null}
    </span>
  );
}

/** The muted "done" tag shown beside the name of a done agent or worktree. */
export function DoneTag() {
  return (
    <span className="dtag dtag--done" title="Marked as done">
      done
    </span>
  );
}
