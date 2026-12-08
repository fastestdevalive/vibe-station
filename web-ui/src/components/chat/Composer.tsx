import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Clock, Mic, Square, Volume2 } from "lucide-react";
import { useVoicePlayback } from "./voice/useVoicePlayback";
import { useVoiceDraft } from "./voice/useVoiceDraft";
import { describeVoiceCommand, interpretVoiceTranscript, startVoiceAgent } from "./voice/voiceCommands";
import type { ApiInstance } from "@/api";
import type { Attachment, Command, UsageInfo } from "@/api/types";
import { useAttachmentDrafts } from "@/hooks/useAttachmentDrafts";
import { COMPOSER_DRAFT_EXTERNAL_EVENT, useComposerDraft } from "@/hooks/useComposerDraft";
import { apiErrorText } from "@/lib/apiErrorText";
import { vibeCommandFromText, withVibeStationCommands } from "@/lib/composerCommands";
import { migrateV1Draft } from "@/lib/skillInvocation";
import { toWire } from "@/lib/mentions";
import { ContextMeter } from "./ContextMeter";
import { ComposerHint, ComposerShell, type HintItem } from "./ComposerShell";
import { ModelSwitch, type ModelAction } from "./ModelSwitch";
import { SendStopControls } from "./SendStopControls";
import { sendStopState } from "./sendStopModel";
import { ScheduleSendPopover } from "./ScheduleSendPopover";
import { SkillEditor, useSoftKeyboardVisible, type SkillEditorHandle } from "./SkillEditor";
import { useMentionConfig } from "@/components/mentions/useMentionConfig";
import { ReviewApiError } from "@/api/errors";
import { ReviewAttachButton, ReviewChip } from "@/components/comments/ReviewAttachButton";
import { reviewErrorText } from "@/components/comments/reviewActions";
import { useCommentStore } from "@/components/comments/useCommentStore";
import { useComposerReview } from "@/components/comments/useComposerReview";

interface ComposerProps {
  api: ApiInstance;
  sessionId: string;
  /** Enqueue a turn (message + resolved attachment ids). `queue: true` forces
   *  a FIFO enqueue (never steers) — the Ctrl/Cmd+Enter path. `reviewCommentIds`
   *  is passed (4th argument) ONLY while a comments chip is attached; such a turn
   *  always queues. Typing alone never includes comments (R127). */
  onSend: (
    message: string,
    attachmentIds: string[],
    queue?: boolean,
    reviewCommentIds?: string[],
  ) => Promise<"queued" | "steered" | undefined | void> | void;
  /** A turn is active — show Stop instead of disabling. */
  busy?: boolean;
  onStop?: () => void;
  /** True while a stop request is pending/in flight. */
  stopPending?: boolean;
  /** When true and busy, the send button label indicates steering instead of queuing. */
  canSteer?: boolean;
  /** Disable input entirely (e.g. reset in progress). */
  disabled?: boolean;
  /** Why sending is blocked while the editor stays editable (signed-out or
   *  removed account). Disables Send and is shown as its tooltip. */
  sendBlockedReason?: string;
  /** The session's account is rate-limited: Send stays enabled, tooltip notes it. */
  accountLimited?: boolean;
  /** Prefill text (e.g. salvaged from a failed queued-turn edit, A9). */
  initialText?: string;
  /** Prefill attachment chips (salvaged from a failed edit, A9). */
  initialAttachments?: Attachment[];
  /** Ref to the editor handle so callers can return focus here (e.g. Escape
   *  from the queued-message tray). */
  textareaRef?: React.RefObject<SkillEditorHandle | null>;
  /** Session's slash-command/skill catalog (`session:meta.commands`).
   *  `undefined` means the catalog hasn't loaded yet — `/` renders as plain
   *  text, no popover, no row (Requirement 11). When loaded, the two
   *  client-injected Vibe Station entries are added ahead of it. */
  commands?: Command[];
  /** A client-injected Vibe Station entry (`/start-fresh`, `/switch`) was
   *  picked — open the pane dialog instead of sending text. */
  onVibeCommand?: (name: string) => void;
  /** Whether to grab keyboard focus (and show the IME) on mount. Defaults to
   *  `true` for the standalone/first-run case; the hosting pane passes
   *  `false` in canvas mode or on a touch device, so focus is never yanked
   *  onto a pane that shouldn't pop the IME. */
  focusOnMount?: boolean;
  /** Current model for this session, shown as a live-switching dropdown in the toolbar. */
  model?: string;
  /** CLI id for the model dropdown (required to enable ModelSwitch). */
  cli?: string;
  /** Mode name — shown as the dropdown's title row. */
  modeName?: string;
  /** Icon key for the dropdown's "(mode default)" row. */
  modeIconKey?: string | null;
  /** Extra dropdown rows below the models (Start fresh… / Switch… / Previous sessions). */
  actions?: ModelAction[];
  /** The chat's ROOT mode differs from this session's mode — show a dimmed
   *  "started as <mode>" beside the dropdown (not for a model-only change). */
  startedAsMode?: string;
  /** The session's account control (`SessionAccountSwitch`), rendered in the
   *  toolbar before Send, where the draft composer puts its `AccountPicker`.
   *  The caller owns the account/CLI data; the composer only places it. */
  accountControl?: ReactNode;
  /** Overrides the idle "Ready" label (e.g. "⚠ Error" after a failed turn). */
  statusLabel?: string;
  /** Turns waiting in the queue (a queued turn stops Send from steering). */
  queuedCount?: number;
  /** Session usage — drives the context-window meter in the status row. */
  usage?: UsageInfo;
  /** Called when the user confirms a scheduled send. If not provided, the schedule button is hidden. */
  onScheduleSend?: (message: string, attachmentIds: string[], fireAt: string, reviewCommentIds?: string[]) => Promise<void>;
}

/** Rich Chat message composer: skill-aware editor + send/stop/schedule, with
 *  attachments uploaded immediately to the session. Layout, chips and
 *  drag-drop live in the shared `ComposerShell` (also used by DraftComposer). */
export function Composer({
  api,
  sessionId,
  onSend,
  busy,
  onStop,
  stopPending,
  canSteer,
  disabled,
  sendBlockedReason,
  accountLimited = false,
  initialText,
  initialAttachments,
  textareaRef,
  commands,
  onVibeCommand,
  focusOnMount = true,
  model,
  cli,
  modeName,
  modeIconKey,
  actions,
  startedAsMode,
  accountControl,
  usage,
  statusLabel,
  queuedCount = 0,
  onScheduleSend,
}: ComposerProps) {
  const mentions = useMentionConfig(api, sessionId);
  const commandNames = (commands ?? []).map((c) => c.name);
  // Injected ONLY once the catalog has loaded: `undefined` must keep the
  // no-popover "skills loading" state (requirement 11), and the injected names
  // stay out of `commandNames` so a typed `/start-fresh` is never migrated
  // into a skill chip.
  const editorCommands = commands === undefined ? undefined : withVibeStationCommands(commands);

  const internalEditorRef = useRef<SkillEditorHandle | null>(null);
  // The editor echoes an applied remote text through onChangeText; do not
  // re-save (or notify sibling bindings of) that echo — it would ping-pong
  // forever when two panes bind the same scope.
  const appliedRemote = useRef<string | null>(null);
  // Salvaged text (from a failed queued-turn edit) wins over the server-owned
  // draft for this session; otherwise seed from the binding's first paint
  // (buffer → server doc → legacy key), migrated once from the v1 form if
  // needed. `text` is the flat brace-token wire string (Decision 2).
  const draft = useComposerDraft(api, sessionId, (remote) => {
    appliedRemote.current = remote;
    internalEditorRef.current?.setText(remote);
    setText(remote);
    setHasContent(remote.trim().length > 0);
  });
  const [text, setText] = useState(() => migrateV1Draft(initialText ?? draft.initialText, commandNames));
  const [hasContent, setHasContent] = useState(() => text.trim().length > 0);

  const [argFocused, setArgFocused] = useState(false);
  const softKeyboardVisible = useSoftKeyboardVisible();

  const { drafts, readyAttachments, error, uploadFiles, removeDraft, reset } = useAttachmentDrafts(
    api,
    sessionId,
    initialAttachments,
  );
  const [sending, setSending] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const review = useComposerReview(api, sessionId, rootRef);
  const hasReview = review.attached.length > 0;
  const scheduleAnchorRef = useRef<HTMLButtonElement | null>(null);
  const [schedulePopoverOpen, setSchedulePopoverOpen] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const setEditorRef = useCallback(
    (el: SkillEditorHandle | null) => {
      internalEditorRef.current = el;
      if (textareaRef) textareaRef.current = el;
    },
    [textareaRef],
  );

  // The review picker's row Attach hands its message to this composer: claim the event and insert into the live
  // editor (no remount, so staged files and the newest keystrokes survive).
  useEffect(() => {
    const onExternal = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId?: string; text?: string }>).detail;
      // `defaultPrevented`: another composer for this session already took it (two panes, one agent).
      if (e.defaultPrevented || d?.sessionId !== sessionId || !d.text || !internalEditorRef.current) return;
      e.preventDefault();
      internalEditorRef.current.appendText(d.text);
    };
    window.addEventListener(COMPOSER_DRAFT_EXTERNAL_EVENT, onExternal);
    return () => window.removeEventListener(COMPOSER_DRAFT_EXTERNAL_EVENT, onExternal);
  }, [sessionId]);

  const voiceInsertion = useRef<{ before: string; expected: string } | null>(null);
  // Voice-command status (skill expansion is silent; agent creation reports here).
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const voice = useVoiceDraft(sessionId, !!disabled, (transcript) => {
    const command = interpretVoiceTranscript(transcript);
    if (command.kind === "create-agent") {
      setVoiceNote(`Starting ${describeVoiceCommand(command)}…`);
      void startVoiceAgent(api, sessionId, command).then((result) => {
        setVoiceNote(
          result.ok ? `Started ${result.mode.name} agent` : `Could not start agent: ${result.reason}`,
        );
      });
      return;
    }
    const normalized = command.kind === "skill" ? command.text : transcript;
    const editor = internalEditorRef.current;
    if (!editor) return;
    const before = editor.getText();
    voiceInsertion.current = { before, expected: before ? `${before}
${normalized}` : normalized };
    editor.appendText(normalized);
  }, (transcript) => {
    const command = interpretVoiceTranscript(transcript);
    // Agent creation never touches the editor, so there is nothing to replace.
    if (command.kind === "create-agent") return false;
    const normalized = command.kind === "skill" ? command.text : transcript;
    const editor = internalEditorRef.current;
    const insertion = voiceInsertion.current;
    if (!editor || !insertion || editor.getText() !== insertion.expected) return false;
    editor.setText(insertion.before ? `${insertion.before}
${normalized}` : normalized);
    voiceInsertion.current = null;
    return true;
  });
  const playback = useVoicePlayback(sessionId);
  const { ready: voiceReady, toggle: toggleVoice } = voice;
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey &&
          event.key.toLowerCase() === "v" && voiceReady && !disabled) {
        event.preventDefault();
        if (!event.repeat) void toggleVoice();
      }
    };
    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [voiceReady, toggleVoice, disabled]);

  const hasAnyContent = hasContent || readyAttachments.length > 0 || hasReview;
  const sendStop = sendStopState({
    busy: !!busy,
    stopPending: !!stopPending,
    hasContent: hasAnyContent,
    canSteer: !!canSteer,
    hasAttachments: readyAttachments.length > 0,
    hasMentions: toWire(text).mentions.length > 0,
    hasReview,
    queuedCount,
    sending,
    disabled: !!disabled,
    sendBlockedReason,
    accountLimited,
  });
  const canSend = sendStop.send.enabled;

  // Auto-focus the composer on mount (mirrors term.focus() in TerminalPane).
  // Composer is re-keyed on sessionId in ChatPane so this fires on every
  // agent/worktree switch, letting the user type immediately without tapping —
  // but ONLY when the hosting pane passed focusOnMount=true (false in canvas
  // mode or on a touch device). When false we don't steal focus / pop the IME.
  useEffect(() => {
    if (focusOnMount) {
      internalEditorRef.current?.focus();
    }
    // Focus decision is intentionally mount-time only (the component is
    // re-keyed on sessionId so it remounts on every agent/worktree switch).
    // It must NOT refocus on a `focusOnMount` flip mid-view (e.g. toggling
    // into canvas mode while the user is already looking at the pane) — that
    // would yank the caret away from wherever it is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleSend(forceQueue: boolean) {
    if (!canSend) return;
    // While a stop is pending a steer is meaningless: the model reports it via `stop.pending`.
    const queue = forceQueue || sendStop.stop.pending;
    review.clearError(); // a stale refusal must not outlive this attempt
    const message = internalEditorRef.current?.getText().trim() ?? text.trim();
    // A typed `/start-fresh` or `/switch` opens the pane dialog and sends
    // nothing (the popover path is handled by SkillEditor's selectCommand).
    if (editorCommands !== undefined && onVibeCommand) {
      const vibe = vibeCommandFromText(message);
      if (vibe) {
        internalEditorRef.current?.clear();
        setText("");
        setHasContent(false);
        draft.clear();
        onVibeCommand(vibe);
        return;
      }
    }
    const ids = readyAttachments.map((a) => a.id);
    const reviewIds = review.attachedIds;
    setSending(true);
    try {
      // `queue` is passed only for the Ctrl/Cmd+Enter path, keeping the plain
      // Enter/button call identical (2 args) for existing callers/tests; the
      // review ids ride as the 4th argument only while a chip is attached.
      if (reviewIds.length > 0) await onSend(message, ids, queue || undefined, reviewIds);
      else if (queue) await onSend(message, ids, true);
      else await onSend(message, ids);
      if (reviewIds.length > 0 && review.scope) useCommentStore.getState().removeLocal(review.scope.scopeId, reviewIds);
      internalEditorRef.current?.clear();
      setText("");
      setHasContent(false);
      draft.clear();
      reset();
    } catch (e) {
      // A review refusal (comments changed elsewhere, over the limit, lease lost) keeps the text and says why;
      // the chip re-derives from the refreshed store. Any other failure behaves as before.
      if (!(e instanceof ReviewApiError)) throw e;
      review.setError(reviewErrorText(e, api, review.scope ?? undefined));
    } finally {
      setSending(false);
    }
  }

  async function handleSchedule(fireAt: string) {
    if (!onScheduleSend || sending) return;
    review.clearError();
    const message = internalEditorRef.current?.getText().trim() ?? text.trim();
    const ids = readyAttachments.map((a) => a.id);
    const reviewIds = review.attachedIds;
    // `sending` also blocks Enter-to-send while the request is in flight, so
    // the same text can't be both scheduled and sent.
    setSending(true);
    setScheduleError(null);
    try {
      if (reviewIds.length > 0) {
        await onScheduleSend(message, ids, fireAt, reviewIds);
        if (review.scope) useCommentStore.getState().removeLocal(review.scope.scopeId, reviewIds);
      } else {
        await onScheduleSend(message, ids, fireAt);
      }
    } catch (e) {
      // Keep the popover open and the text untouched so the user can fix the
      // time and try again — never leave them believing it was scheduled.
      setScheduleError(
        e instanceof ReviewApiError
          ? reviewErrorText(e, api, review.scope ?? undefined)
          : apiErrorText(e, "Couldn't schedule the message."),
      );
      return;
    } finally {
      setSending(false);
    }
    setSchedulePopoverOpen(false);
    internalEditorRef.current?.clear();
    setText("");
    setHasContent(false);
    draft.clear();
    reset();
    // The popover held focus; hand it back so the user can keep typing.
    internalEditorRef.current?.focus();
  }

  const hintItems: HintItem[] = argFocused
    ? [
        { keys: ["Enter", "→"], label: "exits to the message" },
        { keys: ["Backspace"], label: "removes an argument, then the skill" },
        { keys: ["Ctrl/⌘ + Enter"], label: "queues" },
      ]
    : softKeyboardVisible
      ? [
          { keys: ["Enter"], label: "newline" },
          { keys: ["Ctrl/⌘ + Enter"], label: "to queue & send" },
        ]
      : [
          { keys: ["Enter"], label: "to send" },
          { keys: ["Ctrl/⌘ + Enter"], label: "to queue" },
          { keys: ["Shift + Enter"], label: "newline" },
        ];

  return (
    <ComposerShell
      rootRef={rootRef}
      attachments={drafts}
      onRemoveAttachment={removeDraft}
      extraChips={hasReview ? <ReviewChip review={review} /> : undefined}
      error={
        error || review.error || voice.error || playback.error || voice.capped || voice.partial || voice.model?.modelId || voice.alternative || voice.retryOffered || voiceNote ? (
          <>
            {error}
            {voice.error ? <span role="alert">{voice.error}</span> : null}
            {voiceNote ? <span role="status">{voiceNote}</span> : null}
            {playback.error ? <span role="alert">{playback.error}</span> : null}
            {voice.partial ? <span role="status">{voice.partial}</span> : null}
            {voice.model?.modelId ? (
              <span>{voice.model.modelId}{voice.model.confidence === null ? "" : ` · ${Math.round(voice.model.confidence * 100)}%`}</span>
            ) : null}
            {voice.retryOffered ? (
              <button type="button" disabled={disabled || voice.phase !== "idle"} onClick={() => void voice.retranscribe()}>
                Re-transcribe with desktop model
              </button>
            ) : null}
            {voice.alternative ? <span>Desktop transcript · {voice.alternative}</span> : null}
            {voice.capped ? <span role="status">Recording limit reached. Stop recording to transcribe.</span> : null}
            {review.error ? <span role="alert">{review.error}</span> : null}
          </>
        ) : undefined
      }
      onFiles={(files) => void uploadFiles(files)}
      onFocusEditor={() => internalEditorRef.current?.focus()}
      attachDisabled={disabled}
      toolbarStart={
        <>
          {cli ? (
            <ModelSwitch
              api={api}
              sessionId={sessionId}
              cli={cli}
              model={model}
              {...(modeName ? { title: modeName } : {})}
              {...(modeIconKey ? { modeIconKey } : {})}
              {...(actions ? { actions } : {})}
              hideModels={cli === "cursor"}
            />
          ) : model ? (
            <span className="chat-composer__model-chip" title={model}>
              {model}
            </span>
          ) : null}
          {startedAsMode ? (
            <span className="chat-composer__mode-chip chat-composer__mode-chip--started-as" title={`Started as: ${startedAsMode}`}>
              started as {startedAsMode}
            </span>
          ) : null}
        </>
      }
      toolbarEnd={
        <>
          {accountControl}
          {voice.ready || voice.standaloneLoaded ? (
            <>
              <button
                type="button"
                className="chat-composer__schedule-btn chat-composer__voice-btn"
                aria-label={voice.phase === "recording" ? "Stop recording" : "Record voice"}
                aria-keyshortcuts="Control+Shift+V Meta+Shift+V"
                aria-pressed={voice.phase === "recording"}
                title={voice.standaloneLoaded && !voice.ready ? "Stop recording (on-device)" : voice.phase === "recording" ? "Stop recording" : "Record voice"}
                disabled={disabled || voice.phase === "transcribing"}
                onClick={() => void voice.toggle()}
              >
                {voice.phase === "recording" ? <Square size={16} /> : <Mic size={16} />}
              </button>
              <button
                type="button"
                className="chat-composer__schedule-btn"
                aria-label="Play status"
                title="Play status"
                onClick={() => void playback.play(statusLabel || (busy ? "Working" : "Ready"))}
              >
                <Volume2 size={14} />
              </button>
            </>
          ) : voice.standaloneSupported ? (
            <button
              type="button"
              className="chat-composer__schedule-btn chat-composer__voice-btn"
              aria-label="Use on-device transcription"
              title="Server voice unavailable — load the on-device model (downloads verified files once)"
              disabled={disabled || voice.phase !== "idle"}
              onClick={() => void voice.loadStandalone()}
            >
              <Mic size={16} />
            </button>
          ) : null}
          {statusLabel ? (
            <span className="chat-composer__state-label" role="status">
              {statusLabel}
            </span>
          ) : null}
          {onScheduleSend ? (
            <>
              <button
                ref={scheduleAnchorRef}
                type="button"
                className="chat-composer__schedule-btn"
                aria-label="Schedule send"
                title="Schedule send"
                disabled={disabled || !hasAnyContent}
                onClick={() => setSchedulePopoverOpen((v) => !v)}
              >
                <Clock size={14} />
              </button>
              <ScheduleSendPopover
                open={schedulePopoverOpen}
                anchorRef={scheduleAnchorRef}
                error={scheduleError}
                busy={sending}
                {...(hasReview ? { commentChip: <ReviewChip review={review} /> } : {})}
                onSchedule={(fireAt) => void handleSchedule(fireAt)}
                onClose={() => {
                  setSchedulePopoverOpen(false);
                  setScheduleError(null);
                  internalEditorRef.current?.focus();
                }}
              />
            </>
          ) : null}
          <SendStopControls state={sendStop} onStop={onStop} onSend={() => void handleSend(false)} />
        </>
      }
      hint={
        <ComposerHint
          items={hintItems}
          {...(argFocused ? {} : { prefix: <><span aria-hidden>⤓</span> Drop files here</> })}
        />
      }
      footer={
        commands === undefined ? (
          // Requirement 11 / Decision "catalog-unloaded": no row, no popover —
          // "/" renders as plain text until the session's command catalog loads.
          <div className="chat-composer__hint chat-composer__hint--skills">
            Skills loading… "/" inserts plain text until the catalog is ready.
          </div>
        ) : null
      }
    >
      <SkillEditor
        ref={setEditorRef}
        editorKey={sessionId}
        initialText={text}
        commands={editorCommands}
        mentions={mentions}
        disabled={disabled}
        topRight={
          <>
            <ReviewAttachButton review={review} />
            <ContextMeter usage={usage} />
          </>
        }
        ariaLabel="Message"
        placeholder="Type a message…"
        className="chat-composer__textarea"
        onChangeText={(next, content) => {
          const echo = appliedRemote.current === next;
          if (!echo) appliedRemote.current = null;
          setText(next);
          if (!echo) draft.save(next);
          setHasContent(content);
        }}
        onSubmit={() => void handleSend(false)}
        onCtrlEnter={() => void handleSend(true)}
        onArgFocusChange={setArgFocused}
        onBlur={() => draft.flush()}
        {...(onVibeCommand ? { onVibeCommand } : {})}
      />
    </ComposerShell>
  );
}
