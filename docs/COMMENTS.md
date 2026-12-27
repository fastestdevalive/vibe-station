# Comment threads

[Agent / Coding Guidelines](../AGENTS.md#knowledge)

One comment system for text (file, diff, markdown, HTML), pages, videos and devices.

## The idea

- A **thread** is one pin: where it is, its number, open or resolved. A **message** is one text in it, by the user or an agent.
- **Rows never leave on send.** A message moves `draft -> sending -> sent`. Nothing is copied or hidden.
- **A send is one id** (`sendId`), shared by a queued turn, a scheduled message or a Terminal delivery.
- **One writer:** `vst-review`. Others reach it through the `CommentSends` trait in `vst-types`.
- **One event** carries whole threads. Clients use thread ids only.

## Tables

`vst-store/src/comment_tables.rs`. No CHECKs, no foreign keys: scopes and sessions are soft references.

| Table | Columns that matter | Indexes |
|---|---|---|
| `comment_threads` | `id` (client-made), `scopeKind`/`scopeId` (worktree or project), `number`, `targetKind`, `targetKey`, `target` (JSON, as created), `anchor` (JSON), `pictureId`, `resolvedAt`, `resolvedBy` (`user` or session id) | unique `(scope, number)`; `(scope, targetKey)` |
| `comment_messages` | `id`, `threadId`, `author` (`user` or session id), `text`, `state`, `attachedTo`, `sendId`, `sentTo`, `turnId`, `sentAt`, `resolves` | `threadId`; `sendId`; unique `threadId` where `state != 'sent'` |

- One unsent message per thread: a second draft reply edits the first.
- A sent number is not reused. A deleted, never-sent, highest draft frees its number; create with `number` asks for it back (Undo).
- Caps (`vst-types/src/comment_threads.rs`): 500 drafts per scope, 100 messages per thread, text 8192 bytes, quote 2048, picture 10 MB.
- Pictures: `<project data dir>/comment-pictures/<scopeId>/<sha256>.<ext>`. Unreferenced ones older than 7 days are swept at boot.
- A target that does not decode reads as `{ kind: "unknown" }`: listed, never sent. An unknown message state reads as `sent`.

## State rules

| Change | Who | Rule |
|---|---|---|
| Create thread and first draft | user | Idempotent by thread id. Attached (see [Which agent](#which-agent)) unless `attach: false`. |
| Write or delete the draft | user | Only while `draft`. Deleting a thread's only message deletes the thread. |
| `draft -> sending` | `begin_send` | All or nothing. Sets `sendId`, `sentTo`. |
| `sending -> sent` | `finish_send` | Sets `sentTo`, `turnId`, `sentAt`; clears `attachedTo`; reopens a resolved thread. |
| `sending -> draft` | `cancel_send` | Clears `sendId`, `sentTo`. Keeps `attachedTo` only if that session can still receive; follows the scope's other drafts if attached elsewhere. |
| Draft on a resolved thread | user | Reopens it. |
| Agent reply | agent | Inserted `sent`. Reopens a resolved thread. |
| Resolve / reopen | user or agent / user | A thread with a `draft` or `sending` message cannot be resolved (`has_draft`). An agent resolve always adds a message (the note, may be empty). |
| `target` | create | Never changes. `targetKey` and `anchor` are written only by re-anchor; on a resolved thread, only to follow its file. |

Shown, never stored: **Not sent** (has a draft), **Agent replied** (open, last sent message is an agent's), **Resolved** (`resolvedAt` set).

### While the agent has not answered on a comment

For an open thread whose newest sent message is the user's, `CommentMessage.turn` (`{ state, seq }`, on the wire only) says what became of the turn that carried it. `seq` is the turn's user row, to jump to it.

| `turn.state` | Shown | When (read from `sentTo`'s transcript, `TranscriptStore::comment_turn`) |
|---|---|---|
| `running` | **Agent working** | No end row after the turn's user row, and that run is live now. |
| `answered` | **Answered in chat** (jumps to the turn) | The run ended with `result`, no error after it, and wrote text after the comment. |
| absent | nothing | Stopped, failed, silent, lost in a restart, queued (**Sending**), or a Terminal agent. |

- A steered turn has no end of its own: the run it joined counts.
- `vst-review` fills it on every thread that leaves (`comments/turns.rs`, reader wired by the daemon). A turn end re-announces those threads (`CommentSends::turn_ended`).
- Every surface reads it through `turnProgress(thread)`; `ThreadCard` and `SentCommentsCard` already show it.

## Key format per target kind

`key` (column `targetKey`) is what the threads of one surface share.

| Kind | Key | Notes |
|---|---|---|
| `text` | Current file path: repo-relative, or absolute for an artifact | `pathKind` says which. |
| `page` | Scheme, host, port and path, without query or fragment (`localhost` as is) | A file-backed page uses the file path and sets `pathKind`. |
| `video` | Repo-relative path, or absolute artifact path | `pathKind` set. |
| `device` | Device id (for example `avd:Pixel_9`) | |

The surface builds region keys. The daemon checks only length and control characters.

## Following a renamed file

For every file-backed target (`vst-review/src/comments/reanchor_follow.rs`), when the file is gone from its key:

1. The same file under another name: same inode and same content. Candidates: the files in the old folder and, for a repo file, untracked files that are not ignored. An artifact must also be one the user can open.
2. Else, for a repo file, git's rename pairing (`git diff -M`), which covers staged and committed moves. It comes second because it compares content only and may pair a copy.
3. Else, for a repo file that `HEAD` no longer has, the rename pairing of the last commit that removed it (`git mv` and commit in one go, which no diff against `HEAD` shows). Only if that commit was authored **and** committed after the thread was made: an older rename of the same name is not this file's. An uncommitted delete never looks at history. If the name was removed twice since (reused), nothing is followed.
4. Else the path the comment came from (`movedFrom`), only if it holds that content again, or (repo file) it is unchanged from `HEAD` and `HEAD`'s history never had the current path: a checkout of a branch without the rename.

- Never a guess: a copy is not followed, nor are two matches (hard links), more than 2000 listed files, a failed git listing, an empty file or one over 64 MiB. The thread is then `file_missing`.
- A move that changes the inode (another filesystem, write new then delete) is not followed by step 1, only if git pairs it.
- Missed on purpose: a rename commit authored before the comment (amended or cherry-picked from older work), and one made in the same second as the comment.
- A repo comment that is `file_missing` is checked again on every git state change.
- Fingerprints are in memory: a plain rename made while the daemon is down is followed only if git pairs it.
- Resolved threads follow too (key and `movedFrom` only; their anchor is not re-checked). Their watches are the first dropped at the watch limit.

## Sending

`sendId` travels with the carrier. Verbs: begin, finish, cancel, move (`vst-review/src/comments/sends.rs`).

| Path | `sendId` | Begin | Finish | Cancel |
|---|---|---|---|---|
| Rich Chat queue | Minted by the chat route | After every check that can refuse | Once the user row is persisted (queue pop or delivered steer) | Turn cancelled, session released, enqueue failed |
| Queued-message edit | Same | | | `keepComments: false` |
| Schedule | Scheduled row id | Before the row insert | Rich Chat fire: as the queue. Terminal fire: paste confirmed | Row cancelled, dismissed or deleted |
| Terminal send | Delivery row id | With the row | Outcome `Sent` | Every other outcome |
| New session's first turn | Minted by the create route | Before spawn | First user row persisted | Spawn failed |
| Reset carry | Same, plus `move_send` to the new session | | Rich Chat: as the queue. Terminal: launch succeeded | Launch failed |

- `finish_send` is awaited before the agent gets the turn, so a fast reply never meets `not_sent`.
- Comment text is rendered from rows at fire time (`vst-types/src/comment_format.rs`). Schedule and Terminal rows store none, only `withComments`.
- **Never send bare:** a fire or Retry whose send holds no comments fails with `comments_changed`. A failed scheduled row keeps its comments.
- If the user row cannot be written but the turn still runs: `cancel_send`, run without comments.
- A failed steer leaves the send alone; the turn is still queued.
- A message with comments may steer or send now like any other.
- Limits at `begin_send`: 200 comments; 128 KiB for Rich Chat, or what the message leaves of 32 KiB for Terminal. A Terminal paste counts as sent when pasted.
- Session deleted: cancel its sends, detach its drafts. Switched to Terminal or worktree hidden: detach drafts. Scope deleted: delete threads, messages and pictures.

**Boot** (`sends_boot.rs`, after `recover_orphans`, before the poller fires). For each send still `sending`, first match wins:

| Evidence | Result |
|---|---|
| Transcript of `sentTo` has a live user row with `comments.sendId` | Finish with that turn |
| No scheduled or delivery row | Cancel |
| Failed row of an archived session | Cancel |
| Terminal-delivery or Terminal-target row is `sent` | Finish |
| Scheduled row (not a Terminal delivery) `pending` or `failed` | Keep; the row's session is the receiver |
| Anything else | Cancel |

Boot also detaches drafts whose session can no longer receive.

## Which agent

Where a new draft goes (`vst-review/src/comments/attach.rs`, server only):

1. The session the scope's drafts are already attached to, if it can still receive. Checked inside the insert transaction.
2. Else the maker: `artifacts.createdBy` for an artifact file, else `openedBy` from the client.
3. A subagent becomes its top-level parent. A session retired by a reset is followed through `supersededBy`.
4. A Terminal maker: stay detached (the Send menu preselects it).
5. Maker unknown or unusable: the main agent if it is a live Rich Chat agent, else the first live top-level Rich Chat agent by `sortOrder`, else detached.

- A Done chat counts as live. A draft session is never picked, but `attach` accepts it.
- Attach and detach move every draft of the scope at once, so a scope has at most one attached session.
- `attach-some` moves only the listed drafts (`null` detaches just those). One agent per scope still holds: with a session, drafts attached elsewhere move too, in the same transaction. An id without a draft refuses the whole call.
- The UI ticks through `attach-some` only and never falls back to `attach` when it fails: an older daemon would ignore the ids and move everything. A Terminal agent is never attached; its ticks live in the window.
- Detach affects existing drafts only; the next new draft is picked again.

## Existing data

`vst-store/src/comment_import.rs`, run by `ensure_schema` when `comment_threads` does not exist, or an earlier import failed.

| Old data | Becomes |
|---|---|
| `comments` row | One `text` thread (`number` = `pin`) with one user draft |
| Attached rows | Stay attached to the scope's most recently attached session only |
| Held rows | Detached drafts, renumbered if the pin is taken |
| `scheduled_messages.commentsSnapshot`, pending schedule | `sending`, `sendId` = row id |
| Same, Terminal send or failed row | Detached drafts |

- The import is one transaction. On failure the daemon still boots with empty tables plus `comment_import_retry`, and retries each boot.
- Old transcripts keep rendering their `review` field (read-only). Restoring such a card makes new threads.
- Downgrade: an old daemon sees the old comments as they were at upgrade. Newer comments are not synced back.

### Old-table drop rule

Old data is the `comments` table and `scheduled_messages.commentsSnapshot`.

- Drop only if `comment_threads` exists **and** `comment_import_retry` does not.
- Keep the import code for several releases, for users who skip versions.
- In the same change, remove the `commentsSnapshot` fallback in `SCHEDULED_COLS` (`vst-store/src/scheduled.rs`) and the old table and column creation in `schema.rs`.

## Event, REST and CLI

| Surface | What | Details |
|---|---|---|
| WS | `comment-threads:changed { scopeKind, scopeId, upserted, deleted }`, coalesced 250 ms per scope. Refetch on reconnect. | [WebSocket](API-CONTRACT.md#websocket--ws) |
| REST | `/comment-threads*`, `comment-pictures`, `terminal-deliveries`; send routes take `threadIds` | [Review comments](API-CONTRACT.md#review-comments-1) |
| CLI | `vst comment list`, `show`, `reply`, `resolve` | [CLI](API-CONTRACT.md#review-comments) |

- `vst` sends `x-vst-session`. That is attribution, not authentication: see [Security](SECURITY.md).
- A reply stores the caller's active turn as `turnId`; the chat card is built from threads. Outside a turn it shows in the thread only.
- Never log comment bodies. Whatever `RUST_LOG` says, the ACP libraries are capped at ERROR and `tungstenite` below `trace` (`vst-daemon/src/log_setup.rs`). This does not cover the agent adapter's stderr, logged as it is (`vst-agents/src/acp_connection.rs`).

## File map

| Path | Owns |
|---|---|
| `rust/vst-types/src/comment_threads.rs`, `comment_anchor.rs`, `comment_format.rs`, `rest/comment_threads.rs` | Wire types, `CommentSends`, caps, the text the agent gets |
| `rust/vst-types/src/review_legacy.rs` | Old record types, read-only |
| `rust/vst-store/src/comment_*.rs` | Tables, verbs as transactions, queries, attach statements, import |
| `rust/vst-review/src/comments/` | The writer: CRUD, events, verbs, boot settle, agent pick, pictures, re-anchor, Terminal sends, agent replies |
| `rust/vst-review/src/delivery/` | Tmux paste jobs; reports outcomes |
| `rust/vst-daemon/src/comment_routes.rs`, `comment_boot.rs` | Thin handlers; boot wiring |
| `rust/vst-agents/src/json_agent_session/comments.rs` | Comments on queued turns |
| `rust/vst-routes/src/{comment_sends,comment_http,start_comments,reset_carry}.rs` | Send routes, error mapping, first turn, reset |
| `rust/vst-cli/src/commands/comment/` | CLI |
| `web-ui/src/api/{types,commentsClient,mockComments}.ts` | Types, client, mock |
| `web-ui/src/components/comments/data/` | Store (`useCommentStore`), sync, actions, selectors, surface registry |
| `web-ui/src/components/comments/surface/` | Shared overlay kit; `fixture/` is a complete wiring |
| `web-ui/src/components/comments/list/` | The one comment list of a worktree or project, in the tools pane (`CommentsPanel`, mounted by `layout/ToolPanel.tsx`): groups, rows, ticks, opening a row, the tab count button |
| `web-ui/src/components/comments/text/` | File, diff and markdown surfaces |
| `web-ui/src/components/devices/{commentSurface.ts,deviceComments.ts,useCellComments.tsx}` | Device surface ([map](DEVICES.md#where-the-code-is)) |
| `web-ui/src/components/comments/chat/` | Composer rows, sent card, reply card in the transcript |
| `web-ui/src/components/comments/legacy/` | Old `review` card |

## How to add a surface

A browser, video or device surface adds one `CommentSurface` and no table, route or event. Import only from `@/components/comments/surface`.

1. Implement `CommentSurface` (`surface/types.ts`). All rects and points are viewport pixels.

   | Member | Job |
   |---|---|
   | `kind`, `key`, `openedBy?` | Which threads are this surface's; who opened it |
   | `hitTest(x, y)` | Thing under the pointer; `null` outlines the whole surface |
   | `rectOf(thread)` | Sync, from cached rects; `null` = not on screen now |
   | `targetFor(pick)` | Build the `CommentTarget` |
   | `subscribe(onChange)` | Tell the kit to re-read rects |
   | `reveal(thread)` | Scroll or seek |
   | `step?(from, dir)` | Keyboard picking (Tab, Alt+Up/Down, Enter) |
   | `capture?`, `freeze?`, `unfreeze?` | Picture, pause while writing |

2. Call `registerSurfaceKind(kind, { open, name? })` once, when the module loads. `open` shows the tab for a jump; `name` names the target on cards and rows.
3. In the tab:

   | Export | Gives |
   |---|---|
   | `useSurfaceComments(api, scope, kind, key)` | `threads`, `nextNumber`, `actions`, `create`, `unfinished`, `wantedThread` |
   | `useSurfaceBox(surface, { onAbandon })` | The open box and the freeze: `box`, `startNew`, `resume`, `openThread`, `close` |
   | `openCount`, `CommentToggle` | The tab bar's Comment switch and count. The count opens the tools pane's list (`list/useListToggle`). |
   | `CommentLayer`, `CommentBox` | The parts. They take props and do not fetch. |
   | `CommentRows`, `SentCommentsCard`, `AgentRepliesCard`, `PinBadge` | Composer and chat parts |

   A tab has no comment list and no Send button of its own: `list/CommentsPanel` lists every comment of the scope and sends. A row opens the thread through `open` above, so the surface must take `wantedThread` and show its box even when it cannot place it.

4. Copy the layout from the header of `surface/index.ts` and the wiring from `surface/fixture/FixtureTab.tsx`.
5. Check it in `web-ui/gallery.html?scene=comment-surface`.

The app shell already keeps the stores live (`useCommentsSync` in `routes/Workspace.tsx`).
