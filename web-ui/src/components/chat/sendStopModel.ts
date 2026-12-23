/**
 * The ONE state table for the composer's Stop and Send controls (plan Phase 4,
 * "Composer Stop / Send"). Pure: every row of the table is a branch below and a
 * test in `sendStopModel.test.ts`.
 */

export interface SendStopInput {
  /** A turn is active. */
  busy: boolean;
  /** A stop request is pending / in flight. */
  stopPending: boolean;
  /** Text, a ready attachment or an attached review chip is present. */
  hasContent: boolean;
  /** `meta.canSteer`: the running turn can be interrupted and steered. */
  canSteer: boolean;
  hasAttachments: boolean;
  hasMentions: boolean;
  hasReview: boolean;
  queuedCount: number;
  /** Our own send is in flight. */
  sending: boolean;
  /** The composer is disabled (reset pending). */
  disabled: boolean;
  /** Why sending is blocked while the editor stays editable (signed out / removed). */
  sendBlockedReason?: string | undefined;
  /** The session's account is rate-limited (the banner warns; sending still works). */
  accountLimited: boolean;
  /** At least one permission approval card is pending; Enter queues instead of steering. */
  hasPendingApproval?: boolean;
  /** "Enter is send now": while busy, Enter/send never queues — steer when
   *  eligible, otherwise interrupt the active turn and run this turn now. */
  enterIsSendNow?: boolean;
}

export type SendMode = "send" | "steer" | "queue" | "sendNow";

export interface SendStopState {
  stop: {
    /** False reserves the slot (no layout shift) but hides the button. */
    visible: boolean;
    enabled: boolean;
    label: "Stop" | "Stopping…";
    ariaBusy: boolean;
    /** A stop is in flight: steering is gone, a send can only queue. */
    pending: boolean;
  };
  send: {
    enabled: boolean;
    mode: SendMode;
    tooltip: string;
    ariaLabel: string;
  };
}

const TIP_SEND = "Send message";
const TIP_EMPTY_WORKING = "Type a message to queue or steer";
const TIP_STEER = "Interrupts and steers the running turn. Cmd/Ctrl+Enter queues instead";
const TIP_SEND_NOW = "Interrupts the running turn and sends now. Cmd/Ctrl+Enter queues instead";
const TIP_QUEUE = "Sends after the current turn finishes";
const TIP_STOPPING = "Queues until the turn has stopped";
const TIP_RESET = "Reset in progress";
const LIMITED_SUFFIX = " (Limited)";

/** Whether a send during a running turn would steer (vs queue): the one rule, shared with ChatPane's notice. */
export function wouldSteer(i: {
  canSteer: boolean;
  hasAttachments: boolean;
  hasMentions: boolean;
  hasReview: boolean;
  queuedCount: number;
  hasPendingApproval?: boolean;
}): boolean {
  return (
    i.canSteer &&
    !i.hasPendingApproval &&
    !i.hasAttachments &&
    !i.hasMentions &&
    !i.hasReview &&
    i.queuedCount === 0
  );
}

export function sendStopState(i: SendStopInput): SendStopState {
  const stopping = i.stopPending;
  const working = i.busy || stopping;

  const stop: SendStopState["stop"] = {
    visible: working,
    enabled: working && !stopping && !i.disabled,
    label: stopping ? "Stopping…" : "Stop",
    ariaBusy: stopping,
    pending: stopping,
  };

  // What a send would do. While stopping, steering/send-now is gone: always queue.
  let mode: SendMode = "send";
  if (stopping) mode = "queue";
  else if (i.busy) {
    if (wouldSteer(i)) mode = "steer";
    // Review turns always force a FIFO queue (the daemon ignores send_now).
    else if (i.enterIsSendNow && !i.hasReview) mode = "sendNow";
    else mode = "queue";
  }

  const enabled = !i.disabled && !i.sending && !i.sendBlockedReason && i.hasContent;

  let tooltip: string;
  if (i.disabled) tooltip = TIP_RESET;
  else if (i.sendBlockedReason) tooltip = i.sendBlockedReason;
  else if (stopping) tooltip = TIP_STOPPING;
  else if (i.busy && !i.hasContent) tooltip = TIP_EMPTY_WORKING;
  else if (mode === "steer") tooltip = TIP_STEER;
  else if (mode === "sendNow") tooltip = TIP_SEND_NOW;
  else if (mode === "queue") tooltip = TIP_QUEUE;
  else tooltip = TIP_SEND;
  if (i.accountLimited && !i.disabled && !i.sendBlockedReason) tooltip += LIMITED_SUFFIX;

  const ariaLabel =
    mode === "steer"
      ? "Interrupts and steers the running turn"
      : mode === "sendNow"
        ? "Interrupts the running turn and sends now"
        : mode === "queue"
          ? "Send message (queues after current turn)"
          : TIP_SEND;

  return { stop, send: { enabled, mode, tooltip, ariaLabel } };
}
