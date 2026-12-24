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

## @-mentions — draft-form vs wire-form

**Files:** `web-ui/src/lib/mentions.ts` · `web-ui/src/components/mentions/` · `web-ui/src/lexical/`

### The invariant

Mentions inside the editor, drafts, and all UI components below `useChat` use **draft-form** strings containing `{@kind [id, label]}` tokens. Conversion to wire (plain text + `mentions[]` sidecar) happens strictly at send/promotion seams (`useChat.send`/`saveEdit`, `firstTurn.ts`, `ChatPane` schedule, and `DraftComposer` start calls via `toWire` or `toPlainText`).

- **Hydrate with `fromWire` only at the 6 ingress points** (`MessageList.tsx` user items, `useChat` begin-edit, `QueuedTurnEditor`, `ChatPane` initial session load, history, retry).
- **Convert with `toWire` (with sidecar) or `toPlainText` (sidecar-less)** only at the designated send/start sites (`ReviewPicker` is one). Never drop IDs where sidecars cannot travel; `toPlainText` appends `(id=...)` for non-file mentions.
- **Plain text consumers use `renderDraftText`** (`lib/mentions.ts`, unescaped, files stay `@path`): stored comment text, the Terminal message, Copy message and a Terminal schedule's `text`. `toPlainText` is still `escapeSkillText`-escaped and would corrupt code in comments.
- **Never resolve a mention by name.** Mention identity is `{kind, id}`; labels are untrusted hints.
- **Key handlers register once and read refs.** `mentionStateRef` (`{ open, hasSelectable }`) is the single source of popover-open truth passed between plugins and handlers.
- **Adding a new mention kind touches exactly these places (and no hard-coded kind lists elsewhere):**
  1. `MentionKind` in `vst-types` (Rust) and `web-ui/src/api/types.ts`, same commit.
  2. One entry in `MENTION_KINDS` (`components/mentions/kinds.ts`): `kind`, `section`, `singular`, `title`, `Icon`, `caption`, `plainPrefix`, `plainValue`. This single entry already drives the `@section:` scope regex/lookup (`mentionQuery.ts`), the draft-token `isKnownMentionKind` check and `mentionPlainText` (`lib/mentions.ts`), the popover groups and `mentionRows.ts`. Do not add hard-coded copies of the kind list.
  3. One source hook in `useMentionSources.ts` (take `open`, return a stable empty result while closed) and its entry in the returned `Record<MentionKind, SourceResult>`.
  4. `mentionRows.ts` ranks non-file kinds client-side; `file` keeps server order (never re-filter/re-sort server-ranked kinds).
  5. Daemon: id-resolution/validation for the new kind. Tests for the kind def, the source hook and rows.
  Unknown kinds (stale clients) must keep rendering a generic chip: `mentionKindDef` never throws.

---

## Review comments — rows leave on send, snapshots restore

**Files:** `rust/vst-review/src/{service,holds,terminal,schedule,boot}.rs` · `rust/vst-store/src/{comments,comment_consumers}.rs` · `rust/vst-types/src/{review,review_format}.rs` · `rust/vst-daemon/src/review_routes.rs`

- **A Rich Chat send marks the rows, a schedule/Terminal send moves them, in one transaction:** a Rich Chat turn's rows get `heldBy/heldSession/heldTurn/heldAt` on `comments` (deleted `WHERE heldBy=?` by `turn_persisted`, marker cleared by `turn_cancelled`; there is no hold table); a scheduled row keeps its `commentsSnapshot` (`ScheduledReviewPayload`, state `held`/`adopted`/`restored`; adopting inserts it as held rows), as does a Terminal send's `origin='immediate'` row. **A held row is "absent" for every reader** (`LIVE` = `heldBy IS NULL`; the guard test in `vst-store/tests/comment_holds.rs` fails on an unfiltered `comments` statement); only the purges, `list_comment_scopes` and the hold selects see it. The pin index is partial (`WHERE heldBy IS NULL`), so a restore renumbers a taken pin to max+1. Never a second copy: a failure path restores from the same marker/snapshot, once (the payload flip or the marker decides who wins).
- **Single writer.** `vst-review` writes comments. `vst-agents` and `vst-routes` reach it only through `ReviewPort`/`TurnObserver` (`JsonAgentRegistry::set_review_hooks`). Every terminal transition of a `channel='tmux'` row, Terminal comment sends included, goes through `TerminalDeliveryHandle`; `vst-review` never writes a tmux row's state itself. Its `OutcomeObserver` tells `vst-review` the result. `Sent` consumes the comments, scheduled `Rearmed` keeps the snapshot, and other outcomes restore only if the scope exists. `RowCapture` copies the snapshot before cancel or session removal deletes the row.
- **Immediate rows** are inserted claimed + `waiting` (the 1 s poller never sees them), one pending per session (409 `delivery_in_flight`), never re-armed (reset or channel flip fail them), and the paste body is the Appendix A block built at fire time (`review_paste_body`, then `sanitize_paste_text` and the 32 KB cap).
- **Bodies are never logged** (ids and counts only), control/bidi characters are stripped or shown as `<U+202E>`, and a quote can never forge a `2) File:` line (body lines are indented).
- **Boot:** `reconcile_boot()` runs before `recover_orphans` (holds with a matching non-cancelled persisted user row are deleted, others restored; claimed json schedule rows and rows of vanished sessions restored; claimed immediate rows noted so their `error` reads `restart`).
- **Rich Chat never steers a review turn**, and the hold id travels in `EnqueueSpec`; a reset carry rehomes the hold to the carried turn's NEW id.
