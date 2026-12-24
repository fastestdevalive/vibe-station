import { useEffect, useRef } from "react";
import { MessageSquare, MessageSquarePlus } from "lucide-react";
import { isMac } from "./platform";
import "./base.css";

export interface CommentToggleProps {
  /** "Comment" is on: clicks pick instead of reaching the content. */
  active: boolean;
  onActiveChange(active: boolean): void;
  openCount: number;
  /** Any thread at all. Until the first one there is no number button. */
  hasComments: boolean;
  listOpen: boolean;
  onListOpenChange(open: boolean): void;
  disabled?: boolean;
  /** Listen for ⇧⌘C / Ctrl+Shift+C. Set false on tabs that are not focused. Default true. */
  shortcut?: boolean;
}

/** The right end of a tab's bar: Comment, and the open count that opens the list. */
export function CommentToggle(p: CommentToggleProps) {
  const ref = useRef(p);
  ref.current = p;
  const listening = (p.shortcut ?? true) && !p.disabled;
  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.shiftKey || e.altKey || !(isMac() ? e.metaKey : e.ctrlKey) || e.key.toLowerCase() !== "c") return;
      if (e.target instanceof Element && e.target.closest(".xterm")) return; // terminal copy
      e.preventDefault();
      ref.current.onActiveChange(!ref.current.active);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [listening]);

  const keys = isMac() ? "⇧⌘C" : "Ctrl+Shift+C";
  return (
    <span className="cm-toggle">
      <button
        type="button"
        className="cm-btn cm-btn--ghost cm-toggle__comment"
        aria-label="Comment"
        aria-pressed={p.active}
        disabled={p.disabled}
        title={`${p.active ? "Stop commenting (Esc)" : "Point at something and comment"} (${keys})`}
        onClick={() => p.onActiveChange(!p.active)}
      >
        <MessageSquarePlus size={14} aria-hidden="true" />
        <span className="cm-toggle__word">Comment</span>
      </button>
      {p.hasComments || p.listOpen ? (
        <button
          type="button"
          className="cm-btn cm-btn--ghost cm-toggle__list"
          aria-pressed={p.listOpen}
          aria-label={`${p.listOpen ? "Close" : "Show"} the comment list, ${p.openCount} open`}
          title={`${p.listOpen ? "Close" : "Show"} the comment list`}
          onClick={() => p.onListOpenChange(!p.listOpen)}
        >
          <MessageSquare size={14} aria-hidden="true" />
          {p.openCount ? <b>{p.openCount}</b> : null}
        </button>
      ) : null}
    </span>
  );
}
