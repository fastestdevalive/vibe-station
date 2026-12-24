import { useEffect, useRef } from "react";
import { Trash2, X } from "lucide-react";
import type { CommentThread } from "@/api/types";
import { groupThreads } from "./grouping";
import { PinBadge } from "./Pin";
import { ThreadCard, type ThreadCardProps } from "./ThreadCard";
import type { TargetLabel, ThreadActions } from "./types";
import "./list.css";

/** Box text that was never added, kept by the caller in this browser. */
export interface NotFinished {
  id: string;
  label: TargetLabel;
  text: string;
}

export interface CommentListProps extends Pick<ThreadCardProps, "agentOf" | "describe" | "pictureUrl"> {
  /** This tab's threads, resolved ones included. */
  threads: readonly CommentThread[];
  actions: ThreadActions;
  selectedId?: string | null;
  onSelect(threadId: string): void;
  showResolved: boolean;
  onShowResolvedChange(show: boolean): void;
  onClose(): void;
  /** Heading of a thread's group. Default: video time, file, page or device. */
  groupOf?(thread: CommentThread): string;
  /** Threads the surface can't place now. */
  missingIds?: ReadonlySet<string>;
  notFinished?: readonly NotFinished[];
  onResume?(id: string): void;
  onDiscard?(id: string): void;
  /** The Send button and its menu. */
  footer?: React.ReactNode;
}

export function CommentList(p: CommentListProps) {
  const resolved = p.threads.filter((t) => t.resolvedAt).length;
  const shown = p.threads.filter((t) => !t.resolvedAt || p.showResolved || t.id === p.selectedId);
  const pending = p.notFinished ?? [];
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scroller.current?.querySelector(".cm-card--cur")?.scrollIntoView({ block: "nearest" });
  }, [p.selectedId]);

  return (
    <aside className="cm-list" aria-label="Comments">
      <div className="cm-list__hd">
        <b>Comments</b>
        {resolved ? (
          <button type="button" className="cm-btn cm-btn--ghost" aria-pressed={p.showResolved} onClick={() => p.onShowResolvedChange(!p.showResolved)}>
            Resolved {resolved}
          </button>
        ) : null}
        <button type="button" className="cm-ib" aria-label="Close comments" title="Close comments" onClick={p.onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="cm-list__scroll" ref={scroller}>
        {pending.length ? <div className="cm-list__group">Not finished</div> : null}
        {pending.map((n) => (
          <article key={n.id} className="cm-card">
            <PinBadge state="unfinished" />
            <button type="button" className="cm-card__body cm-card__resume" aria-label="Unfinished comment. Continue writing." onClick={() => p.onResume?.(n.id)}>
              <span className="cm-card__eln">
                <b>{n.label.name}</b>
                <span>{n.label.detail}</span>
              </span>
              <span className="cm-card__place">{n.label.place}</span>
              <span className="cm-card__text">{n.text}</span>
            </button>
            <button type="button" className="cm-ib" aria-label="Delete unfinished comment" title="Delete" onClick={() => p.onDiscard?.(n.id)}>
              <Trash2 size={13} />
            </button>
          </article>
        ))}
        {groupThreads(shown, p.groupOf).map((g) => (
          <section key={g.label} className="cm-list__section" aria-label={g.label}>
            <div className="cm-list__group">{g.label}</div>
            {g.threads.map((t) => (
              <ThreadCard
                key={t.id}
                thread={t}
                actions={p.actions}
                selected={t.id === p.selectedId}
                onSelect={p.onSelect}
                missing={p.missingIds?.has(t.id)}
                agentOf={p.agentOf}
                describe={p.describe}
                pictureUrl={p.pictureUrl}
              />
            ))}
          </section>
        ))}
        {!shown.length && !pending.length ? (
          <div className="cm-list__empty">
            <b>{p.threads.length ? "All resolved" : "No comments yet"}</b>
            Press Comment, then point at something.
          </div>
        ) : null}
      </div>
      {p.footer ? <div className="cm-list__foot">{p.footer}</div> : null}
    </aside>
  );
}
