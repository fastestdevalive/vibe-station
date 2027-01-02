import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { renameHasFocus } from "@/lib/focusPane";
import { CHAT_COMPOSER_PLACEHOLDER } from "./composerCopy";
import { Clock } from "lucide-react";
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
import { ModelSwitch, type ModeMenuData, type ModelAction } from "./ModelSwitch";
import {
  COMPOSER_READ_EVENT,
  COMPOSER_REPLACE_EVENT,
  takeComposerContent,
  type ComposerContent,
  type ComposerReadDetail,
  type ComposerReplaceDetail,
} from "./composerHandoff";
import { SendStopControls } from "./SendStopControls";
import { sendStopState } from "./sendStopModel";
import { PermissionChip } from "@/components/permissions/PermissionChip";
import { useSessionPermissions } from "@/components/permissions/useSessionPermissions";
import { inheritOptionProps } from "@/components/permissions/permissionLabels";
import { usePermissionsStore } from "@/store/permissionsStore";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { sessionLabel } from "@/lib/sessionLabel";
import { ScheduleSendPopover } from "./ScheduleSendPopover";
import { SkillEditor, useSoftKeyboardVisible, type SkillEditorHandle } from "./SkillEditor";
import { useMentionConfig } from "@/components/mentions/useMentionConfig";
import { ReviewApiError } from "@/api/errors";
import { commentErrorText } from "@/components/comments/data/threadActions";
import { useComposerComments } from "@/components/comments/chat/useComposerComments";
import { useEnterIsSendNow } from "@/hooks/useEnterIsSendNow";

interface ComposerProps {
  api: ApiInstance;
  sessionId: string;
  /** Enqueue a turn (message + resolved attachment ids). `queue: true` forces
   *  a FIFO enqueue (never steers) — the Ctrl/Cmd+Enter path. `threadIds`
   *  is passed (4th argument) ONLY while a comments chip is attached; comments
   *  don't change how the turn is sent. `sendNow` (5th)
   *  is true only for the "Enter is send now" immediate steer/interrupt path. */
  onSend: (
    message: string,
    attachmentIds: string[],
    queue?: boolean,
    threadIds?: string[],
    sendNow?: boolean,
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
  /** Mode + model data from `useModelMenu`; adds the Mode submenu to the dropdown. */
  modeMenu?: ModeMenuData;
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
  onScheduleSend?: (message: string, attachmentIds: string[], fireAt: string, threadIds?: string[]) => Promise<void>;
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
  modeMenu,
  startedAsMode,
  accountControl,
  usage,
  statusLabel,
  queuedCount = 0,
  onScheduleSend,
}: ComposerProps) {
  const mentions = useMentionConfig(api, sessionId);
  const [enterIsSendNow] = useEnterIsSendNow(api);
  // A done agent is stopped: sending a message resumes it.
  const liveState = useWorkspaceStore((s) => s.sessionStates[sessionId]);
  const donePlaceholder = useServerStore((s) => {
    const session = s.sessions.find((x) => x.id === sessionId);
    return session && (liveState ?? session.state) === "done" ? `Message ${sessionLabel(session)} to resume it…` : null;
  });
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

  const { drafts, readyAttachments, error, uploadFiles, removeDraft, setDrafts, reset } = useAttachmentDrafts(
    api,
    sessionId,
    initialAttachments,
  );
  const [sending, setSending] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const comments = useComposerComments(api, sessionId);
  const hasComments = comments.attachedIds.length > 0;
  const commentChip = hasComments ? (
    <span className="comment-composer-count">
      {comments.attachedIds.length === 1 ? "1 comment" : `${comments.attachedIds.length} comments`} attached
    </span>
  ) : null;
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

  // `appendComposerDraft` hands text to this composer: claim the event and insert into the live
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

  // `replaceComposer` swaps the whole content (Fork, Revert, Undo): claim its event, or take what
  // was left for this session before it mounted.
  useEffect(() => {
    const apply = (content: ComposerContent) => {
      internalEditorRef.current?.setText(content.text);
      setText(content.text);
      setHasContent(content.text.trim().length > 0);
      setDrafts(content.attachments);
    };
    const onReplace = (e: Event) => {
      const d = (e as CustomEvent<ComposerReplaceDetail>).detail;
      if (e.defaultPrevented || d.sessionId !== sessionId || !internalEditorRef.current) return;
      e.preventDefault();
      apply(d.content);
    };
    const left = takeComposerContent(sessionId);
    if (left) apply(left);
    window.addEventListener(COMPOSER_REPLACE_EVENT, onReplace);
    return () => window.removeEventListener(COMPOSER_REPLACE_EVENT, onReplace);
  }, [sessionId, setDrafts]);

  // `readComposer` asks what is in here now (Revert keeps the draft it replaces, Undo checks it).
  const readyRef = useRef(readyAttachments);
  readyRef.current = readyAttachments;
  useEffect(() => {
    const onRead = (e: Event) => {
      const d = (e as CustomEvent<ComposerReadDetail>).detail;
      const editor = internalEditorRef.current;
      if (d.content || d.sessionId !== sessionId || !editor) return;
      d.content = { text: editor.getText(), attachments: readyRef.current };
    };
    window.addEventListener(COMPOSER_READ_EVENT, onRead);
    return () => window.removeEventListener(COMPOSER_READ_EVENT, onRead);
  }, [sessionId]);

  const sessionPermissions = useSessionPermissions(api, sessionId);
  const globalDefault = usePermissionsStore((s) => s.globalDefault);
  const sessionWorktree = useServerStore((s) => {
    const sess = s.sessions.find((x) => x.id === sessionId);
    return sess?.worktreeId ? s.worktrees.find((w) => w.id === sess.worktreeId) : undefined;
  });
  const inheritProps = inheritOptionProps(sessionWorktree, globalDefault);
  const hasPendingApproval = (sessionPermissions?.pending.length ?? 0) > 0;

  const hasAnyContent = hasContent || readyAttachments.length > 0 || hasComments;
  const sendStop = sendStopState({
    busy: !!busy,
    stopPending: !!stopPending,
    hasContent: hasAnyContent,
    canSteer: !!canSteer,
    hasAttachments: readyAttachments.length > 0,
    hasMentions: toWire(text).mentions.length > 0,
    queuedCount,
    sending,
    disabled: !!disabled,
    sendBlockedReason: comments.limit ?? sendBlockedReason,
    accountLimited,
    hasPendingApproval,
    enterIsSendNow,
  });
  const canSend = sendStop.send.enabled;

  // Auto-focus the composer on mount (mirrors term.focus() in TerminalPane).
  // Composer is re-keyed on sessionId in ChatPane so this fires on every
  // agent/worktree switch, letting the user type immediately without tapping —
  // but ONLY when the hosting pane passed focusOnMount=true (false in canvas
  // mode or on a touch device). When false we don't steal focus / pop the IME.
  useEffect(() => {
    if (focusOnMount && !renameHasFocus()) {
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
    comments.clearError(); // a stale refusal must not outlive this attempt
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
    // Ticks pressed just before Send are written first; `sending` blocks a second press meanwhile.
    const waiting = comments.settle();
    if (waiting) setSending(true);
    const taken = waiting ? await waiting : comments.current;
    if (!taken || (!message && !ids.length && !taken.ids.length)) return setSending(false);
    const threadIds = taken.ids;
    // "Enter is send now": only for the plain Enter/Send path while busy, never
    // for Ctrl/Cmd+Enter or stop-pending queueing.
    const sendNow = enterIsSendNow && !!busy && !queue;
    setSending(true);
    try {
      // `queue` is passed only for the Ctrl/Cmd+Enter path, keeping the plain
      // Enter/button call identical (2 args) for existing callers/tests; the
      // comment ids ride as the 4th argument only while a chip is attached.
      if (threadIds.length > 0 && sendNow) await onSend(message, ids, false, threadIds, true);
      else if (threadIds.length > 0) await onSend(message, ids, queue || undefined, threadIds);
      else if (sendNow) await onSend(message, ids, false, undefined, true);
      else if (queue) await onSend(message, ids, true);
      else await onSend(message, ids);
      if (threadIds.length > 0) taken.drop();
      internalEditorRef.current?.clear();
      setText("");
      setHasContent(false);
      draft.clear();
      reset();
    } catch (e) {
      // A comment refusal (comments changed elsewhere) keeps the text and says why. Any other failure behaves as before.
      if (!(e instanceof ReviewApiError)) throw e;
      comments.setError(commentErrorText(e, "Couldn't send the comments."));
      comments.refetchIfMoved(e);
    } finally {
      setSending(false);
    }
  }

  async function handleSchedule(fireAt: string) {
    if (!onScheduleSend || sending || comments.limit) return;
    comments.clearError();
    const message = internalEditorRef.current?.getText().trim() ?? text.trim();
    const ids = readyAttachments.map((a) => a.id);
    const waiting = comments.settle();
    if (waiting) setSending(true);
    const taken = waiting ? await waiting : comments.current;
    if (!taken) return setSending(false);
    const threadIds = taken.ids;
    // `sending` also blocks Enter-to-send while the request is in flight, so
    // the same text can't be both scheduled and sent.
    setSending(true);
    setScheduleError(null);
    try {
      if (threadIds.length > 0) {
        await onScheduleSend(message, ids, fireAt, threadIds);
        taken.drop();
      } else {
        await onScheduleSend(message, ids, fireAt);
      }
    } catch (e) {
      comments.refetchIfMoved(e);
      // Keep the popover open and the text untouched so the user can fix the
      // time and try again — never leave them believing it was scheduled.
      setScheduleError(
        e instanceof ReviewApiError
          ? commentErrorText(e, "Couldn't schedule the message.")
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

  // Requirement 11 / Decision "catalog-unloaded": no popover — "/" renders as plain text until the session's
  // command catalog loads. The notice sits inside the one-line hint row, never as a row of its own: its arrival
  // would otherwise move the composer (28px) right after a draft lands here (M3).
  const skillsLoading =
    commands === undefined ? (
      <span className="chat-composer__hint--skills">Skills loading… "/" inserts plain text until the catalog is ready.</span>
    ) : null;
  const dropHint = argFocused ? null : (
    <>
      <span aria-hidden>⤓</span> Drop files here
    </>
  );
  const hintPrefix =
    skillsLoading && dropHint ? (
      <>
        {skillsLoading} · {dropHint}
      </>
    ) : (
      (skillsLoading ?? dropHint)
    );
  return (
    <ComposerShell
      rootRef={rootRef}
      attachments={drafts}
      onRemoveAttachment={removeDraft}
      tray={comments.rows}
      error={
        error || comments.error || comments.limit ? (
          <>
            {error}
            {comments.limit ? <span role="alert">{comments.limit}</span> : null}
            {comments.error ? <span role="alert">{comments.error}</span> : null}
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
              {...(modeMenu ? { modeMenu } : {})}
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
          {sessionPermissions && typeof api.patchSessionPermissions === "function" ? (
            <PermissionChip
              effectiveLevel={sessionPermissions.effective.level}
              permissionChoice={sessionPermissions.permissionChoice}
              cannotAskReason={sessionPermissions.cannotAskReason}
              askCaveat={sessionPermissions.askCaveat}
              allowedKinds={sessionPermissions.allowedKinds}
              inheritLabel={inheritProps.inheritLabel}
              inheritDetail={inheritProps.inheritDetail}
              turnRunning={!!busy}
              onSelectChoice={async (choice) => {
                const snap = await api.patchSessionPermissions(sessionId, choice);
                usePermissionsStore.getState().applySnapshot(snap);
              }}
              onRevokeKind={async (kind) => {
                const snap = await api.deleteSessionAllowedKind(sessionId, kind);
                usePermissionsStore.getState().applySnapshot(snap);
              }}
            />
          ) : null}
        </>
      }
      toolbarEnd={
        <>
          {accountControl}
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
                disabled={disabled || !hasAnyContent || !!comments.limit}
                onClick={() => setSchedulePopoverOpen((v) => !v)}
              >
                <Clock size={14} />
              </button>
              <ScheduleSendPopover
                open={schedulePopoverOpen}
                anchorRef={scheduleAnchorRef}
                error={scheduleError}
                busy={sending}
                {...(sessionPermissions?.effective.level === "ask" && !sessionPermissions.cannotAskReason
                  ? { note: "This agent asks before commands. If you're away when it runs, it will wait for you." }
                  : {})}
                {...(commentChip ? { commentChip } : {})}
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
          {...(hintPrefix ? { prefix: hintPrefix } : {})}
        />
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
            <ContextMeter usage={usage} />
          </>
        }
        ariaLabel="Message"
        placeholder={donePlaceholder ?? CHAT_COMPOSER_PLACEHOLDER}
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
