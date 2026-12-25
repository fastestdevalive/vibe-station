import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "@/lib/copyText";
import { formatChatTime, formatWorkedDuration } from "@/lib/chatTime";
import { TurnActions } from "./revert/TurnActions";

/** `say()` shows the shared "Copied" for 1.5s. Null outside a `CopyAnnouncer` (a row then keeps its own live region). */
const CopyAnnounceContext = createContext<{ say: (text?: string) => symbol; clear: (token: symbol) => void } | null>(null);

/** ONE polite live region per chat for the "Copied" announcement, instead of one per message row. */
export function CopyAnnouncer({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState("");
  const latest = useRef<symbol | null>(null);
  const api = useMemo(
    () => ({
      // Clear then set on the next tick so a repeat "Copied" is announced again; returns this caller's token.
      say: (text = "Copied") => {
        const token = Symbol("copied");
        latest.current = token;
        setMsg("");
        setTimeout(() => {
          if (latest.current === token) setMsg(text);
        }, 0);
        return token;
      },
      // Only the latest announcer may clear.
      clear: (token: symbol) => {
        if (latest.current !== token) return;
        latest.current = null;
        setMsg("");
      },
    }),
    [],
  );
  return (
    <CopyAnnounceContext.Provider value={api}>
      {children}
      <span className="chat-actions__sr" role="status" aria-live="polite">{msg}</span>
    </CopyAnnounceContext.Provider>
  );
}

interface MessageActionsProps {
  variant: "user" | "agent";
  /** Text placed on the clipboard; empty hides the copy button. Never logged. */
  text: string;
  /** ISO time shown in the row (omitted → no time). */
  ts?: string;
  /** Agent rows: "Worked for …" when known. */
  durationMs?: number;
  /** User rows: a queued/steering message shows "Queued" instead of the time. */
  queued?: boolean;
  /** `text` is only the loaded part of the reply: the button and the announcement say so. */
  partial?: boolean;
  /** The row's turn: gives it the Fork and Revert icons. */
  turnId?: string;
  /** User rows: the message's `logSeq`. */
  seq?: number;
  /** User rows: steered into a running turn. */
  steered?: boolean;
}

/** Time (+ "Worked for"), Copy, Fork and Revert under a user bubble or at the end of an agent turn. */
export const MessageActions = memo(function MessageActions({ variant, text, ts, durationMs, queued, partial, turnId, seq, steered }: MessageActionsProps) {
  const announce = useContext(CopyAnnounceContext);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const token = useRef<symbol | null>(null);
  useEffect(() => () => {
    if (timer.current) {
      clearTimeout(timer.current);
      if (token.current) announce?.clear(token.current);
    }
  }, [announce]);
  const time = queued ? null : formatChatTime(ts);
  if (!text && !time && !queued) return null;
  const onCopy = async () => {
    if (!(await copyText(text))) return;
    setCopied(true);
    if (announce) token.current = announce.say(partial ? "Copy loaded part" : undefined);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setCopied(false);
      if (token.current) announce?.clear(token.current);
    }, 1500);
  };
  // ONE text run ("2:44 PM · Worked for 3m 12s") so the middot has a single even space each side.
  const metaText = [
    queued ? "Queued" : time?.label,
    durationMs != null && !queued ? `Worked for ${formatWorkedDuration(durationMs)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const noun = variant === "user" ? "message" : "reply";
  const copyLabel = partial ? "Copy loaded part" : `Copy ${noun}`;
  const meta = metaText ? (
    <span className="chat-actions__meta" {...(time && !queued ? { title: time.full } : {})}>
      {metaText}
    </span>
  ) : null;
  // User rows read time, copy, fork, revert (Revert at the right edge); agent rows copy, fork, time.
  return (
    <div className={`chat-actions chat-actions--${variant}`}>
      {variant === "user" ? meta : null}
      {text ? (
        <button
          type="button"
          className="chat-actions__copy"
          aria-label={copyLabel}
          title={copyLabel}
          onClick={onCopy}
        >
          {copied ? <Check size="1.15em" aria-hidden className="chat-actions__check" /> : <Copy size="1.15em" aria-hidden />}
        </button>
      ) : null}
      {announce ? null : <span className="chat-actions__sr" role="status" aria-live="polite">{copied ? (partial ? "Copy loaded part" : "Copied") : ""}</span>}
      {turnId ? <TurnActions kind={variant} turnId={turnId} seq={seq} queued={queued} steered={steered} /> : null}
      {variant === "agent" ? meta : null}
    </div>
  );
});
