/**
 * The draft composer for starts that have no server draft: a new Vibe chat (M8) and a new subagent (S4).
 * Same box, rows and order as `DraftComposer`; Start creates the session directly, then sends the first turn.
 * The text is a server-owned draft, live on every client, under the target's own scope (`vibe:…` / `subagent:…`, see
 * `components/draftsync`). Only the text syncs: harness, model, channel, account, permissions and files stay in this box.
 */
import { useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { CliId, PermissionChoice, Session } from "@/api/types";
import type { DraftAttachment } from "@/hooks/useAttachmentDrafts";
import { sendJsonFirstTurn } from "@/api/firstTurn";
import { appendComposerDraft } from "@/hooks/useComposerDraft";
import { showToast } from "@/lib/toast";
import { useServerStore } from "@/hooks/useServerStore";
import { useSkillCommands } from "@/hooks/useSkillCommands";
import { useModesStore, ensureLoaded, reloadModes } from "@/store/modesStore";
import { useVibesStore } from "@/store/vibesStore";
import { usePermissionsStore } from "@/store/permissionsStore";
import { accountOf, draftAccountId } from "@/lib/accounts";
import { toPlainText } from "@/lib/mentions";
import type { MentionEditorConfig } from "@/components/mentions/types";
import { ComposerShell } from "../chat/ComposerShell";
import { RichChatToggle } from "../chat/RichChatToggle";
import { SkillEditor, type SkillEditorHandle } from "../chat/SkillEditor";
import { PermissionChip } from "../permissions/PermissionChip";
import { inheritOptionProps } from "../permissions/permissionLabels";
import { AccountPicker } from "../accounts/AccountPicker";
import { AddAccountDialog } from "../accounts/AddAccountDialog";
import { NewModeDialog } from "../dialogs/NewModeDialog";
import { ConfirmDialog } from "../dialogs/ConfirmDialog";
import { clearDraftText, mayHaveDraftText, subagentDraftScope, useDraftText, vibeDraftScope } from "../draftsync";
import { AgentSetupRow } from "./AgentSetupRow";
import { LocalDraftAgentBar } from "./DraftAgentBar";
import { rememberAgentSetup, useAgentSetup, type AgentSetup } from "./useAgentSetup";
import { errorMessage } from "./draftComposerHelpers";
import { sessionLabel } from "@/lib/sessionLabel";
import type { SupportedCli } from "@/api/types";
import "./DraftComposer.css";

export type LocalDraftTarget =
  | { kind: "vibe"; vibeId: string; draftId?: string }
  | { kind: "subagent"; parentSessionId: string };

const localDraftScope = (t: LocalDraftTarget) =>
  t.kind === "vibe" ? vibeDraftScope(t.vibeId, t.draftId) : subagentDraftScope(t.parentSessionId);

interface LocalDraftComposerProps {
  api: ApiInstance;
  target: LocalDraftTarget;
  onStarted: (result: { sessionId: string; session: Session }) => void;
  onDiscard?: () => void;
}

/** Keyed by scope: one mount only ever edits one draft. */
export function LocalDraftComposer(props: LocalDraftComposerProps) {
  return <ScopedDraftComposer key={localDraftScope(props.target)} {...props} />;
}

function ScopedDraftComposer({ api, target, onStarted, onDiscard }: LocalDraftComposerProps) {
  const scope = localDraftScope(target);
  const vibeId = target.kind === "vibe" ? target.vibeId : null;
  const parent = useServerStore((s) =>
    target.kind === "subagent" ? s.sessions.find((x) => x.id === target.parentSessionId) : undefined,
  );
  const vibe = useVibesStore((s) => (vibeId ? s.vibes.find((v) => v.id === vibeId) : undefined));
  const modes = [...useModesStore((s) => s.modes).values()];
  const modesLoaded = useModesStore((s) => s.loaded);
  const accounts = useServerStore((s) => s.accounts);
  const globalPermDefault = usePermissionsStore((s) => s.globalDefault);
  const worktree = useServerStore((s) => (parent?.worktreeId ? s.worktrees.find((w) => w.id === parent.worktreeId) : undefined));

  const draft = useDraftText(api, scope, {
    onRemote: (text) => {
      setPrompt(text);
      editorRef.current?.setText(text);
    },
  });
  const [prompt, setPrompt] = useState(draft.initialText);
  const [files, setFiles] = useState<File[]>([]);
  // null = follow the parent (subagent) or Rich Chat (Vibe).
  const [channelPick, setChannelPick] = useState<boolean | null>(null);
  const [accountId, setAccountId] = useState("");
  const [permissionChoice, setPermissionChoice] = useState<PermissionChoice>("inherit");
  const [clis, setClis] = useState<SupportedCli[]>([]);
  const [clisLoaded, setClisLoaded] = useState(false);
  const [lastModeId, setLastModeId] = useState<string | undefined>(undefined);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newModeOpen, setNewModeOpen] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const editorRef = useRef<SkillEditorHandle | null>(null);
  const { skillCommands, editorSeq, editorReady } = useSkillCommands(true, api);

  useEffect(() => {
    void ensureLoaded(api);
    void api
      .getSupportedClis()
      .then(setClis)
      .catch(() => {})
      .finally(() => setClisLoaded(true));
    void api
      .getSettings()
      .then((s) => setLastModeId(s.lastModeId))
      .catch(() => {})
      .finally(() => setSettingsLoaded(true));
  }, [api]);

  useEffect(() => {
    if (editorReady) setTimeout(() => editorRef.current?.focus(), 0);
  }, [editorReady]);

  const isSubagent = target.kind === "subagent";
  const setup = useAgentSetup({
    preferred: vibe
      ? { cli: vibe.defaultCli, model: vibe.defaultModel ?? "", modeId: vibe.defaultModeId ?? "" }
      : null,
    inherit: isSubagent ? { cli: parent?.cli ?? "", model: "", modeId: parent?.modeId ?? "" } : null,
    lastModeId,
    modes,
    cliIds: clis.map((c) => c.id),
    ready: modesLoaded && clisLoaded && settingsLoaded,
  });
  // A subagent the user has not touched sends none of the three: the daemon copies the parent's setup.
  const inherited = isSubagent && !setup.picked;
  const cli = inherited ? (parent?.cli ?? setup.cli) : setup.cli;
  const cliInfo = clis.find((c) => c.id === cli);
  const jsonSupported = cliInfo?.supportsJson ?? true;
  const isJson = jsonSupported && (channelPick ?? (parent ? (parent.channel ?? "json") === "json" : true));
  const displayAccountId = accountId || draftAccountId(accounts, cli, parent);
  const account = cli ? accountOf(accounts, cli, displayAccountId ?? "system") : undefined;
  const accountBlocked = accountId !== "" && account?.auth === "signed_out";
  const effectiveLevel =
    permissionChoice !== "inherit" ? permissionChoice : (vibe?.permissionChoice ?? worktree?.permissionChoice ?? "inherit");
  const permLevel = effectiveLevel === "inherit" ? globalPermDefault : effectiveLevel;
  const askUnsupported = permLevel === "ask" ? (isJson ? cliInfo?.askUnsupportedJson : cliInfo?.askUnsupportedTmux) : null;
  const ready = target.kind === "vibe" || parent != null;

  function changeText(text: string) {
    setPrompt(text);
    draft.save(text);
  }

  function discard() {
    clearDraftText(api, scope);
    onDiscard?.();
  }

  /** An account belongs to a CLI: moving to another one drops the pick. */
  function resetForCli(next: string | undefined) {
    if (next !== cli) setAccountId("");
  }

  async function start() {
    if (submitting || !ready || !prompt.trim() || accountBlocked || askUnsupported) return;
    setSubmitting(true);
    setError(null);
    const common = {
      prompt: toPlainText(prompt.trim()),
      channel: isJson ? ("json" as const) : ("tmux" as const),
      skipAutoTurn: isJson,
      ...(accountId ? { accountId } : {}),
      ...(permissionChoice !== "inherit" ? { permissionChoice } : {}),
    };
    const used: AgentSetup = setup.current();
    // What to send. A Vibe always names its CLI, or "No mode" would get the Vibe's default mode back.
    const chosen = inherited
      ? {}
      : {
          ...(used.cli ? { cli: used.cli as CliId } : {}),
          ...(used.modeId ? { modeId: used.modeId } : {}),
          ...(used.model ? { model: used.model } : {}),
        };
    try {
      let session: Session;
      if (target.kind === "vibe") {
        session = await api.createVibeChat({ vibeId: target.vibeId, ...chosen, ...common });
      } else if (parent?.vibeId) {
        session = await api.createVibeChat({ vibeId: parent.vibeId, sourceAgentId: parent.id, ...chosen, ...common });
      } else if (parent?.worktreeId) {
        // `modeId: null` and no cli: the daemon copies the parent's setup and folder.
        session = await api.createSession({
          worktreeId: parent.worktreeId,
          type: "agent",
          sourceAgentId: parent.id,
          ...chosen,
          modeId: inherited ? null : used.modeId || null,
          ...common,
        });
      } else if (parent?.projectId) {
        session = await api.createDirectSession({
          target: "direct",
          projectId: parent.projectId,
          type: "agent",
          sourceAgentId: parent.id,
          ...chosen,
          ...common,
        });
      } else {
        throw new Error("The parent agent is gone.");
      }
      // A subagent's setup is its parent's business, not the next agent's default.
      if (!isSubagent) rememberAgentSetup(used);
      useServerStore.getState().applySessionCreated(session);
      // Not `draft.clear()`: this box may have closed while the agent was being created.
      clearDraftText(api, scope);
      // The agent exists from here on: a failed first send must not invite a second create.
      let sent = true;
      if (isJson) {
        try {
          await sendJsonFirstTurn(api, session.id, prompt, files);
        } catch {
          sent = false;
          appendComposerDraft(api, session.id, prompt);
        }
      }
      onStarted({ sessionId: session.id, session });
      // After `onStarted`, so its "Started …" toast does not replace this one.
      if (!sent) {
        showToast(
          files.length > 0
            ? "Started, but the first message wasn't sent. The text is in the composer; attach the files again."
            : "Started, but the first message wasn't sent. It's in the composer.",
        );
      }
    } catch (e) {
      setError(errorMessage(e, "Failed to start agent."));
    } finally {
      setSubmitting(false);
    }
  }

  const chips: DraftAttachment[] = files.map((f, i) => ({
    attachment: { id: `staged-${i}`, name: f.name, path: "", size: f.size, mime: f.type || "application/octet-stream" },
  }));
  const mentions: MentionEditorConfig = {
    api,
    projectId: parent?.projectId ?? null,
    worktreeId: parent?.worktreeId ?? null,
    selfSessionId: null,
  };
  const startButton = (
    <button
      type="button"
      className="btn btn--primary chat-composer__send"
      onClick={() => void start()}
      disabled={submitting || !ready || !prompt.trim() || accountBlocked || Boolean(askUnsupported)}
      aria-label={target.kind === "subagent" ? "Start subagent" : "Start agent"}
    >
      <Play size={13} />
      <span className="draft-composer__start-label">{submitting ? "Starting…" : "Start"}</span>
    </button>
  );

  const parentName = parent ? sessionLabel(parent) : "its parent";
  const parentWhere = parent?.dir ? `/${parent.dir}` : worktree ? `${worktree.name || worktree.branch} root` : "Project root";

  return (
    // A Vibe draft has no logo or caption above the box, so the ✕ needs its own band.
    <div className={"draft-composer draft-composer--local" + (target.kind === "vibe" && onDiscard ? " draft-composer--short" : "")}>
      <LocalDraftAgentBar parent={parent} vibeId={vibeId} cli={cli} isJson={isJson} prompt={prompt} />
      <div className="draft-composer__body">
        {onDiscard ? (
          <button
            type="button"
            className="draft-composer__discard"
            onClick={() => (prompt.trim() || mayHaveDraftText(api, scope) ? setConfirmDiscard(true) : discard())}
            aria-label="Discard draft"
          >
            ✕
          </button>
        ) : null}
        <div className="draft-composer__stage-inner">
          {isSubagent ? (
            <>
              <img src="/logo.svg" alt="" className="draft-composer__logo" aria-hidden />
              <h2 className="draft-composer__caption">
                {parent ? `New subagent of ${parentName}` : "New subagent"}
              </h2>
            </>
          ) : null}
          <div className="draft-composer__box">
            <AgentSetupRow
              api={api}
              setup={setup}
              modes={modes}
              clis={clis}
              channel={isJson ? "json" : "pty"}
              disabled={submitting}
              inherited={inherited}
              fromVibe={!!vibe && !setup.picked}
              onCliChange={resetForCli}
              onNewMode={() => setNewModeOpen(true)}
            />
            {error || askUnsupported ? (
              <div className="draft-composer__error error-text" role="alert">
                {error ?? askUnsupported}
              </div>
            ) : null}
            <div className="draft-composer__composer">
              {editorReady ? (
                <ComposerShell
                  className="chat-composer--draft"
                  attachments={chips}
                  onRemoveAttachment={(id) => setFiles((p) => p.filter((_, i) => `staged-${i}` !== id))}
                  onFocusEditor={() => editorRef.current?.focus()}
                  onFiles={(added) => setFiles((p) => [...p, ...added])}
                  attachDisabled={submitting || !isJson}
                  attachTitle={isJson ? "Attach files" : "Attachments are only sent to Rich Chat agents"}
                  toolbarStart={
                    <RichChatToggle
                      checked={isJson}
                      disabled={!jsonSupported || submitting}
                      onChange={(on) => setChannelPick(on)}
                    />
                  }
                  toolbarEnd={
                    <>
                      {cli ? (
                        <PermissionChip
                          effectiveLevel={permLevel}
                          permissionChoice={permissionChoice}
                          askCaveat={null}
                          {...inheritOptionProps(worktree, globalPermDefault)}
                          onSelectChoice={(c) => setPermissionChoice(c)}
                        />
                      ) : null}
                      {cli ? (
                        <AccountPicker
                          cli={cli}
                          value={displayAccountId}
                          disabled={submitting}
                          onChange={setAccountId}
                          onAddAccount={() => setAddAccountOpen(true)}
                        />
                      ) : null}
                      {startButton}
                    </>
                  }
                >
                  <SkillEditor
                    ref={editorRef}
                    editorKey={`local-${scope}-${editorSeq}`}
                    initialText={prompt}
                    commands={skillCommands}
                    mentions={mentions}
                    ariaLabel="Prompt"
                    placeholder={
                      target.kind === "subagent"
                        ? "What should this subagent do?"
                        : vibe
                          ? `Start a new chat with ${vibe.name}…`
                          : "What should this agent do?"
                    }
                    className="chat-composer__textarea"
                    onChangeText={changeText}
                    onSubmit={() => void start()}
                    disabled={submitting}
                  />
                </ComposerShell>
              ) : null}
            </div>
          </div>
          {isSubagent ? (
            <p className="draft-dialog__hint">
              Starts in <code>{parentWhere}</code>, like its parent, and sits under {parentName} in the sidebar.
            </p>
          ) : null}
        </div>
      </div>
      {addAccountOpen && cliInfo ? (
        <AddAccountDialog open api={api} cli={cliInfo} onClose={() => setAddAccountOpen(false)} />
      ) : null}
      <ConfirmDialog
        open={confirmDiscard}
        title="Discard draft?"
        message="What you typed in it is lost."
        confirmLabel="Discard draft"
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          discard();
        }}
      />
      {newModeOpen ? (
        <NewModeDialog
          open
          api={api}
          onClose={() => setNewModeOpen(false)}
          onSaved={async () => {
            setNewModeOpen(false);
            await reloadModes(api);
            const all = [...useModesStore.getState().modes.values()];
            const added = all[all.length - 1];
            if (added) {
              resetForCli(added.cli);
              setup.pickMode(added);
            }
          }}
        />
      ) : null}
    </div>
  );
}
