import { useEffect, useRef } from "react";
import { SendHorizontal, Square } from "lucide-react";
import type { SendStopState } from "./sendStopModel";
import "./composer.css";

interface SendStopControlsProps {
  state: SendStopState;
  onStop?: (() => void) | undefined;
  onSend: () => void;
}

/**
 * Stop (reserved slot, hidden when nothing runs) then Send, at the end of the
 * composer toolbar. Behaviour comes from `sendStopState`; this only draws it.
 * A repeat Stop click is ignored by a ref until `stopPending` arrives, so a
 * double click cannot fire two stop requests.
 */
export function SendStopControls({ state, onStop, onSend }: SendStopControlsProps) {
  const { stop, send } = state;
  const stopClicked = useRef(false);
  // The guard lifts once the request is visible as pending, or the turn ended.
  useEffect(() => {
    if (state.stop.ariaBusy || !state.stop.visible) stopClicked.current = false;
  }, [state.stop.ariaBusy, state.stop.visible]);

  return (
    <>
      <button
        type="button"
        className="chat-stop-btn"
        data-hidden={stop.visible ? undefined : "true"}
        aria-hidden={stop.visible ? undefined : true}
        aria-label="Stop turn"
        aria-busy={stop.ariaBusy || undefined}
        title={stop.label}
        tabIndex={stop.visible ? undefined : -1}
        disabled={!stop.enabled}
        onClick={() => {
          if (stopClicked.current) return;
          stopClicked.current = true;
          onStop?.();
        }}
      >
        <Square size={10} fill="currentColor" aria-hidden />
        {stop.ariaBusy ? <span className="chat-stop-btn__label">{stop.label}</span> : null}
      </button>
      <button
        type="button"
        className="btn btn--primary chat-composer__send"
        aria-label={send.ariaLabel}
        title={send.tooltip}
        disabled={!send.enabled}
        onClick={onSend}
      >
        <SendHorizontal size={13} />
        <span className="chat-composer__send-label">Send</span>
      </button>
    </>
  );
}
