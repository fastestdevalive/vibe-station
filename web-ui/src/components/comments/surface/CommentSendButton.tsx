import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Copy, Plus, Unlink } from "lucide-react";
import type { TerminalDeliveryState } from "@/api/types";
import "./base.css";
import "./send.css";

/** One agent in the menu. */
export interface SendAgent {
  id: string;
  name: string;
  icon?: ReactNode;
  /** State or reason beside the name ("" = nothing). */
  note: string;
  disabled: boolean;
}

/** A Terminal delivery still to be shown: waiting, pasting, timed out or failed. */
export interface SendDelivery {
  id: string;
  agentName: string;
  state: TerminalDeliveryState;
  message?: string;
}

export interface CommentSendButtonProps {
  /** Ticked comments: what the primary button would send. */
  count: number;
  /** Unsent comments left unticked. */
  untickedCount?: number;
  /** Too many ticked: shown, and Send is off. */
  limitText?: string;
  /** A muted line under the button. */
  note?: string;
  onOpenChange?(open: boolean): void;
  /** "Attach K more". */
  onAttachRest?(): void;
  /** Who gets them; `null` = nobody picked ("Send N to…" opens the menu). */
  target: { id: string; name: string; canSend: boolean; why?: string } | null;
  agents: readonly SendAgent[];
  deliveries: readonly SendDelivery[];
  /** The last action's failure. */
  error: string | null;
  busy: boolean;
  offline: boolean;
  /** There are unsent comments / some are attached: what the last two entries need. */
  canCopy: boolean;
  canDetach: boolean;
  onSend(): void;
  onPick(agentId: string): void;
  onNewAgent(): void;
  onCopy(): void;
  onDetach(): void;
  onCancelDelivery(id: string): void;
  onRetryDelivery(id: string): void;
  onDismissDelivery(id: string): void;
}

/** The Send split button and its menu, for the comment list's footer. Props come from `useCommentSend`. */
export function CommentSendButton(p: CommentSendButtonProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { target, count: n } = p;
  const rest = p.untickedCount ?? 0;
  const { onOpenChange } = p;
  useEffect(() => {
    if (!open) return;
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!root.current?.contains(t) && !menu.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (menu.current?.contains(document.activeElement)) root.current?.querySelector<HTMLElement>(".cm-send__more")?.focus();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // The menu is portaled and fixed, so no pane can clip it: above the button and its lines, right edges aligned, kept 8px
  // inside the window. Re-placed after every render (its rows change) and when anything scrolls or resizes.
  const place = () => {
    const el = menu.current;
    const at = root.current?.getBoundingClientRect();
    if (!el || !at) return;
    el.style.minWidth = `${Math.min(Math.max(at.width, 240), window.innerWidth - 16)}px`;
    el.style.maxHeight = `${Math.max(Math.min(at.top - 12, 260), 0)}px`;
    el.style.left = `${Math.max(8, Math.min(at.right - el.offsetWidth, window.innerWidth - 8 - el.offsetWidth))}px`;
    el.style.bottom = `${window.innerHeight - at.top + 4}px`;
  };
  useLayoutEffect(() => {
    if (open) place();
  });
  useEffect(() => {
    if (!open) return;
    // It sits at the end of its portal root: hand it the focus, as Tab from the arrow no longer reaches it.
    menu.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  // With nothing ticked the button only opens the menu; it never sends.
  const attachOnly = n === 0 && rest > 0;
  const idle = !p.offline && !p.busy;
  const canSend = attachOnly ? idle : idle && n > 0 && !p.limitText && (target ? target.canSend : true);
  const label = attachOnly
    ? `Attach ${rest} to…`
    : `Send ${n || ""} to${target ? ` ${target.name}` : "…"}`.replace("  ", " ");
  const choose = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div className="cm-send" ref={root}>
      {p.deliveries.map((d) => (
        <DeliveryLine key={d.id} d={d} {...p} />
      ))}
      {p.error ? (
        <div className="cm-send__note" role="alert">
          {p.error}
        </div>
      ) : null}
      {p.limitText ? (
        <div className="cm-send__note" role="alert">
          {p.limitText}
        </div>
      ) : null}
      {n > 0 && rest > 0 && p.onAttachRest ? (
        <button type="button" className="cm-btn cm-btn--link cm-send__rest" disabled={!idle} onClick={p.onAttachRest}>
          Attach {rest} more
        </button>
      ) : null}
      <div className="cm-send__split">
        <button
          type="button"
          className="cm-btn cm-btn--primary cm-send__go"
          disabled={!canSend}
          title={!attachOnly && target && !target.canSend ? `${target.name}: ${target.why}` : undefined}
          onClick={() => (target && !attachOnly ? p.onSend() : setOpen(true))}
        >
          <span>{label}</span>
        </button>
        <button
          type="button"
          className="cm-btn cm-btn--primary cm-send__more"
          aria-label="Choose where to send"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </div>
      {p.note ? <div className="cm-send__hint">{p.note}</div> : null}
      {open ? createPortal(
        <div className="cm-send__menu" role="menu" aria-label="Send to" ref={menu}>
          <div className="cm-send__cap">Send to</div>
          {p.agents.map((a) => (
            <button
              key={a.id}
              type="button"
              role="menuitemradio"
              aria-checked={a.id === target?.id}
              className="cm-send__item"
              disabled={a.disabled || p.offline}
              onClick={choose(() => p.onPick(a.id))}
            >
              {a.icon}
              <span className="cm-send__name">{a.name}</span>
              <span className="cm-send__why">{a.note}</span>
              {a.id === target?.id ? <Check size={13} aria-hidden="true" /> : null}
            </button>
          ))}
          <button type="button" role="menuitem" className="cm-send__item" disabled={p.offline} onClick={choose(p.onNewAgent)}>
            <Plus size={14} aria-hidden="true" />
            <span className="cm-send__name">New agent…</span>
          </button>
          <div className="cm-send__sep" role="separator" />
          <button type="button" role="menuitem" className="cm-send__item" disabled={p.offline || !p.canCopy} onClick={choose(p.onCopy)}>
            <Copy size={14} aria-hidden="true" />
            <span className="cm-send__name">Copy as text</span>
          </button>
          <button type="button" role="menuitem" className="cm-send__item" disabled={p.offline || !p.canDetach} onClick={choose(p.onDetach)}>
            <Unlink size={14} aria-hidden="true" />
            <span className="cm-send__name">Detach</span>
          </button>
        </div>,
        // Only the fullscreen element's subtree is painted while something is fullscreen.
        document.fullscreenElement ?? document.body,
      ) : null}
    </div>
  );
}

function DeliveryLine({
  d,
  onCancelDelivery,
  onRetryDelivery,
  onDismissDelivery,
}: { d: SendDelivery } & Pick<CommentSendButtonProps, "onCancelDelivery" | "onRetryDelivery" | "onDismissDelivery">) {
  const name = d.agentName;
  const live = d.state === "waiting" || d.state === "pasting";
  const text =
    d.state === "waiting"
      ? `Waiting for ${name} to be ready`
      : d.state === "pasting"
        ? `Pasting into ${name}…`
        : d.state === "timed_out"
          ? `${name} was not ready in time`
          : `Couldn’t send to ${name}${d.message ? `: ${d.message}` : ""}`;
  return (
    <div className={`cm-send__delivery${live ? "" : " cm-send__delivery--bad"}`} role="status">
      <span>{text}</span>
      {d.state === "waiting" ? (
        <button type="button" className="cm-btn cm-btn--link" onClick={() => onCancelDelivery(d.id)}>
          Cancel
        </button>
      ) : null}
      {!live ? (
        <>
          <button type="button" className="cm-btn cm-btn--link" onClick={() => onRetryDelivery(d.id)}>
            Retry
          </button>
          <button type="button" className="cm-btn cm-btn--link" onClick={() => onDismissDelivery(d.id)}>
            Dismiss
          </button>
        </>
      ) : null}
    </div>
  );
}
