# Composing and delivering messages

[Agent / Coding Guidelines](../../AGENTS.md)

---

## Draft text sync — server-owned composer draft text, one owner, pushed live

**Files:** `rust/vst-daemon/src/draft_text/{mod,routes,boot}.rs` · `web-ui/src/components/draft/LocalDraftComposer.tsx` · `rust/vst-store/src/draft_texts.rs` · `rust/vst-types/src/draft_text.rs` · `web-ui/src/api/{types,draftTextClient,mockDraftText}.ts` · `web-ui/src/components/draftsync/` · `web-ui/src/store/globalDraftStore.ts`

- **One owner.** `rust/vst-daemon/src/draft_text/mod.rs` (`DraftTextHandle`) is the single writer of the `draft_texts` table: it validates the scope grammar + existence (`global-new`, a session id, `schedule:<sessionId>` for the Terminal agent's schedule box, `review-picker:<kind>:<id>`, `vibe:<vibeId>` and `vibe:<vibeId>:<draftId>` for a Vibe's "New chat" box and its draft tabs with `draftId` = 1–64 of `[A-Za-z0-9_-]`, `subagent:<parentSessionId>` for a "New subagent" draft), enforces the 65 536-byte cap, lets `vst-store` assign `revision = prev + 1`, and broadcasts `DraftTextChanged` only on a real change (equal text → same doc, no event). Existence checks use the non-cloning `StoreHandle::{worktree,session,vibe}_exists` scans, never `get_all_projects()`/`find_session()` clones on the PUT hot path. Routes (`routes.rs`) are thin; the web client never talks to `vst-store`. No crate-graph change, no `docs/STATUS-INDICATORS.md` change.
- **Clear paths, exactly three:** a send (or the Start / Discard of a Vibe or subagent draft) clears the row with a client `PUT ""`; a session or Vibe delete clears it via the central subscriber (`spawn_deletion_subscriber`, started from `run.rs`), which deletes the session-id, `schedule:<sessionId>` and `subagent:<sessionId>` rows on `SessionDeleted` and every `vibe:<vibeId>` row on `VibeDeleted`; orphan rows only via the migration-gated `boot::sweep_after_migration`. **Empty tombstones are never purged** — deleting the row would restart `revision` at 1 under an open client holding a higher one, making it drop real updates.
- **Bodies are never logged** (R8): `tracing` carries `scope` and `len` only. Do not add a log line with the text.
- **No FK to sessions** (projects are deleted/re-inserted on save), so nothing cascades; the subscriber + boot sweep are the only garbage collection.
- **Wire types are hand-mirrored:** `vst-types/src/draft_text.rs` is the source of truth; a REST/WS change updates `web-ui/src/api/types.ts` (`DraftTextDoc`, the `draft-text:changed` `WSEvent` member) in the same commit.
- **Vibe and subagent drafts** (`draft/LocalDraftComposer.tsx`) sync the text only; harness, model, channel, account, permissions and files stay in the box. Tab titles and the "Discard draft?" check read it with `readDraftText` (re-rendered by `useDraftTextSelector`; the check uses `mayHaveDraftText`, true while the server text is unknown), and Start / Discard clear it with `clearDraftText`, which works with no editor mounted. A Start or Discard before the doc loads is buffered with `baseRevision: -1` and replaces whatever the server holds; a send through the binding's `clear()` does not. Old `vst:localDraft:<scope>` keys are moved in once by `migrateLocalDrafts`.
- **The global draft has one source of truth:** `globalDraftStore.ts` never persists `draftPrompt` (only `draftConfig`); the server row `global-new` owns the prompt, and `draftsync/globalDraftMirror.ts` is the only bridge. Never add a second writer or a second poll loop for this data.
- **The composer's own write never echoes back:** events with the writer's `clientId` and events at `revision <= heldRevision` are dropped client-side (`draftsync/reconcile.ts`); a remote apply sets `localText = lastSynced` before touching the editor, so applying never re-PUTs.

---

## Replacing composer content — one way

**Files:** `web-ui/src/components/chat/composerHandoff.ts` · `web-ui/src/components/chat/Composer.tsx`

- Use `replaceComposer(api, sessionId, { text, attachments })` to swap what a session's composer holds (Fork, Revert, Undo). `text` is draft form (`fromWire` first). Do not set the draft text or the editor yourself.
- A mounted composer takes it at once. Otherwise the draft text is saved and the attachments wait in memory until it mounts; a reload keeps only the text.
- Read the current content with `readComposer`. To append to a draft, this is not the path.

---

## @-mentions — draft-form vs wire-form

**Files:** `web-ui/src/lib/mentions.ts` · `web-ui/src/components/mentions/` · `web-ui/src/lexical/`

### The invariant

Mentions inside the editor, drafts, and all UI components below `useChat` use **draft-form** strings containing `{@kind [id, label]}` tokens. Conversion to wire (plain text + `mentions[]` sidecar) happens strictly at send/promotion seams (`useChat.send`/`saveEdit`, `firstTurn.ts`, `ChatPane` schedule, and `DraftComposer` start calls via `toWire` or `toPlainText`).

- **Hydrate with `fromWire` only at the 6 ingress points** (`MessageList.tsx` user items, `useChat` begin-edit, `QueuedTurnEditor`, `ChatPane` initial session load, history, retry).
- **Convert with `toWire` (with sidecar) or `toPlainText` (sidecar-less)** only at the designated send/start sites. Never drop IDs where sidecars cannot travel; `toPlainText` appends `(id=...)` for non-file mentions.
- **Plain text consumers use `renderDraftText`** (`lib/mentions.ts`, unescaped, files stay `@path`): stored comment text, the Terminal message, Copy message and a Terminal schedule's `text`. `toPlainText` is still `escapeSkillText`-escaped and would corrupt code in comments.
- **Never resolve a mention by name.** Mention identity is `{kind, id}`; labels are untrusted hints.
- **Key handlers register once and read refs.** `mentionStateRef` (`{ open, hasSelectable }`) is the single source of popover-open truth passed between plugins and handlers.
- **Adding a new mention kind touches exactly these places (and no hard-coded kind lists elsewhere):**
  1. `MentionKind` in `vst-types` (Rust) and `web-ui/src/api/types.ts`, same commit.
  2. One entry in `MENTION_KINDS` (`components/mentions/kinds.ts`): `kind`, `section`, `singular`, `title`, `Icon`, `caption`, `plainPrefix`, `plainValue`, and `entity` when the id names a server-store record (own icon, live name, link in sent messages). This single entry already drives the `@section:` scope regex/lookup (`mentionQuery.ts`), the draft-token `isKnownMentionKind` check and `mentionPlainText` (`lib/mentions.ts`), the popover groups and `mentionRows.ts`. Do not add hard-coded copies of the kind list.
  3. One source hook in `useMentionSources.ts` (take `open`, return a stable empty result while closed) and its entry in the returned `Record<MentionKind, SourceResult>`.
  4. `mentionRows.ts` ranks non-file kinds client-side; `file` keeps server order (never re-filter/re-sort server-ranked kinds).
  5. Daemon: id-resolution/validation for the new kind. Tests for the kind def, the source hook and rows.
  Unknown kinds (stale clients) must keep rendering a generic chip: `mentionKindDef` never throws.

---

## Review comments — threads stay, a send moves their state

Model, state rules and file map: [Comment threads](../COMMENTS.md).

**Files:** `rust/vst-review/src/comments/{threads,sends,sends_boot,attach,pictures,reanchor,terminal_sends}.rs` · `rust/vst-store/src/{comment_threads,comment_sends,comment_import}.rs` · `rust/vst-types/src/{comment_threads,comment_format}.rs` · `rust/vst-daemon/src/comment_routes.rs`

- **Rows never leave.** A thread is one pin, a message one text in it; a message goes `draft -> sending -> sent`. A thread has at most one unsent message.
- **A send is one id** (`sendId`), shared by a queued turn (minted by the route), a scheduled row (the row id), a Terminal delivery (the delivery id) or a new session's first turn. `begin_send` is all or nothing; `finish_send` is awaited before the agent gets the turn; `cancel_send` makes drafts again; `move_send` follows a reset.
- **Single writer.** `vst-review` writes comments. `vst-agents` and `vst-routes` reach it only through `CommentSends`. Every terminal transition of a `channel='tmux'` row goes through `TerminalDeliveryHandle`, whose `OutcomeObserver` finishes the send when pasted and cancels it otherwise (a failed *scheduled* row keeps its comments).
- **Never send bare.** A row made with comments (`withComments`) whose send holds none any more fails (`comments_changed`); the text is rendered from rows at fire time.
- **No await after the enqueue** inside a timed scheduled delivery, or a timed-out fire could be retried and sent twice.
- **Bodies are never logged** (ids and counts only), control/bidi characters are stripped or shown as `<U+202E>`, and a quote can never forge a `2) File:` line (body lines are indented).
- **Boot:** `settle_sends_at_boot` (after `recover_orphans`, before the poller fires) finishes, keeps or cancels every `sending` send.
- **Agent replies are born `sent`** (`vst comment reply|resolve`, `vst-review/src/comments/agent_replies.rs`), carry the turn they were written in, and the chat card is built from the threads (no transcript event). The caller must be in the thread's scope.
- **Comments don't change what Enter does.** A steered message carries the block and finishes its send on delivery; a failed steer leaves the send alone (the turn stays queued).

---

## `html` comment surface — the daemon finds the source lines

**Files:** `rust/vst-review/src/comments/{html_plain,anchor,reanchor,threads}.rs` · `rust/vst-types/src/{comment_anchor,comment_format}.rs`

`surface: "html"` is selected text of a rendered HTML file. The daemon ignores client-supplied lines on create and resolves the quote itself (`html_plain.rs`, all whitespace ignored): a static match or a unique raw-file literal (≥8 chars) gets source lines, and generated text is re-anchored to `cant_check` / `generated`.

Comment threads on a rendered report or a dev page are made by `web-ui/src/components/browser/comments/` ([In-app browser §5](../IN-APP-BROWSER.md#5-comments-on-rendered-reports-and-pages)): selected report text is a `text` target with `surface: "html"`, a pick is a `page` target.
