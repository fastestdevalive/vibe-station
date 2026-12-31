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
  /** Also answer a plain C (under `shortcut`). For content that takes no typing: video, device screens. */
  bareKey?: boolean;
}

/** A C that is nobody's typing: not in a field, a menu or a dialog elsewhere, and not already taken. */
function isBareKey(e: KeyboardEvent, toggle: Element): boolean {
  if (e.defaultPrevented || e.repeat || e.isComposing || e.metaKey || e.ctrlKey || e.shiftKey) return false;
  // A tab kept mounted behind another one.
  if (toggle.checkVisibility?.({ visibilityProperty: true }) === false) return false;
  if (!(e.target instanceof Element)) return true;
  if (e.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, [role="menu"], [role="listbox"]'))
    return false;
  // A focused chat video answers for itself, not the file tab beside it.
  const chat = e.target.closest(".video-comments--chat");
  if (chat && !chat.contains(toggle)) return false;
  // An open dialog elsewhere takes the key, focused or not. A comment being read (`.cm-pop--thread`) does not.
  // A pane's own dialog (`.pane-dialog-host`, maybe on a hidden agent) only takes it while focused.
  const modals = [...document.querySelectorAll('[aria-modal="true"]')].filter(
    (d) => !d.closest(".pane-dialog-host") && d.checkVisibility?.({ visibilityProperty: true }) !== false,
  );
  const dialogs = [e.target.closest('[role="dialog"]:not(.cm-pop--thread)'), ...modals];
  return dialogs.every((d) => !d || d.contains(toggle));
}

/** The right end of a tab's bar: Comment, and the open count that opens the list. */
export function CommentToggle(p: CommentToggleProps) {
  const ref = useRef(p);
  ref.current = p;
  const root = useRef<HTMLSpanElement>(null);
  const listening = (p.shortcut ?? true) && !p.disabled;
  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key?.toLowerCase() !== "c" || e.altKey) return; // autofill sends keydowns without `key`
      const chord = e.shiftKey && (isMac() ? e.metaKey : e.ctrlKey);
      if (!chord && !(ref.current.bareKey && root.current && isBareKey(e, root.current))) return;
      if (e.target instanceof Element && e.target.closest(".xterm")) return; // terminal copy
      e.preventDefault();
      ref.current.onActiveChange(!ref.current.active);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [listening]);

  const chordKeys = isMac() ? "⇧⌘C" : "Ctrl+Shift+C";
  const keys = p.bareKey ? `C or ${chordKeys}` : chordKeys;
  return (
    <span className="cm-toggle" ref={root}>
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
