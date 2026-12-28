# Fork and Revert

[Agent / Coding Guidelines](../AGENTS.md#knowledge)

- **Fork:** a new session with the chat from before a message, or through a reply. Same working directory; no file changes.
- **Revert:** put this agent's file changes back, fork the agent's chat before the message, hide the rows from it on.
- **Undo:** bring back rows, memory and files. Offered until the next user send.
- Fork asks for confirmation first, from a message and from a reply.
- Only the user can do these: a request from an agent session is refused. Rich Chat only.

## Owners

| Part | Code |
| --- | --- |
| Snapshots, file plan, writes | `rust/vst-checkpoints` (knows no chat or harness) |
| Harness chat copy | `AgentPlugin::fork_chat` ([plugins](PLUGINS.md#fork-and-revert)) |
| Rows, chat ids, meta | `rust/vst-agents/src/json_agent_session/{fork,revert,chat_origin,checkpoints}.rs` |
| Order, guards, crash record | `rust/vst-routes/src/chat_history/` (`fork`, `revert`, `undo`, `settle`, `undo_window`); HTTP in `rust/vst-daemon/src/chat_history_routes.rs` |
| REST | [API contract](API-CONTRACT.md#fork-and-revert) |

## File checkpoints

- Before and after every Rich Chat turn, the agent's folder becomes a git tree in a private repo, `<vst_home>/checkpoints/<repoKey>/repo.git`. The user's `.git` is only read.
- A changed path is **explained** when replaying the turn's own tool diffs on the old content gives the new content. Anything else (your edit, a script, a formatter, a missing diff) is not.
- Ignored files, files over 10 MB and unreadable files are left out. A plain folder over 20,000 files or 500 MB is not snapshotted.
- A failed or slow snapshot never blocks a message. That turn and everything older cannot be reverted to.
- Deleting a project or Vibe removes its private repo; deleting a worktree unpins the roots that are gone.

## File verdicts

Only paths changed by a reverted turn are listed. Each is walked newest turn first, from what is on disk, comparing with every turn's `after`. An edit made between two turns is kept that way.

| Verdict | Means | Ticked by default |
| --- | --- | --- |
| `clean` | disk is what the agent left | yes |
| `keeps_others` | a three-way merge removes the agent's change and keeps the rest | yes |
| `unknown` | a turn's change is not explained by the agent's diffs | no |
| `conflict` | cannot merge (same lines, binary, mode, path taken); ticking overwrites | no |

- A file is all or nothing. Undo has two verdicts: `clean` (unchanged since) and `edited` (unticked, ticked = replace).

## Order of a Revert

The route holds the session's spawn lock and history lock, so no turn starts in between.

1. Guards: idle, empty queue, no background tasks or running child sessions.
2. Plan the files again. A ticked verdict that differs gives `plan_changed`.
3. Fork the agent's chat. The old chat is untouched.
4. Pin the blobs to write; save the record as `applying`.
5. Write the files.
6. **Commit point:** one `messages.db` transaction hides the rows and appends the card.
7. `settle(record)`.

Undo is the mirror, with state `undoing`.

## Crash safety

`session_reverts` is the only record. `settle` runs after success, after any failure and at boot, and may run twice. Whether the card row is live decides:

| State | Card | Result |
| --- | --- | --- |
| `applying` | no | files put back, record dropped |
| `applying` | yes | new chat ids stored, `active` |
| `undoing` | yes | files put back, still `active` |
| `undoing` | no | old chat ids stored, `undone` |

- A committed Revert or Undo also clears the session's `lastLine`, so a session list never quotes a hidden message.
- Putting back skips a file that was edited since.
- If it fails, the record stays. The next Revert, Undo or user send (and each boot) tries again, and is refused while it still fails.
- The record holds `repoKey` and `root`, so it does not depend on the turn's checkpoint row.

## Chat memory

| Route | When | What the agent knows |
| --- | --- | --- |
| Native (`exact`) | the harness can cut there | the real earlier chat; a failed load fails the turn, never starts an empty chat |
| Transcript (`approximate`) | no native fork, the cut point is not found, or (Fork only) the source's saved chat no longer loads | a Markdown export named at the end of the next message |
| Fresh (`exact`) | before the first turn | nothing |

## Web UI

All in `web-ui/src/components/chat/revert/` unless a path is given.

| Part | Code |
| --- | --- |
| Row icons, and why one is dimmed | `TurnActions.tsx`, `turnActionsModel.ts` |
| Fork: confirm, create, fill its composer, open it | `useForkFlow.ts`, `ForkConfirm.tsx` |
| Revert and Undo dialog | `useRevertFlow.ts`, `RevertDialog.tsx`, `RevertFileList.tsx` |
| Ticks, row words, "composer unchanged" | `revertModel.ts` |
| Divider with "Undo revert" | `RevertCard.tsx` |
| Composer read and replace | `web-ui/src/components/chat/composerHandoff.ts` ([rule](agent-guide/composing-messages.md#replacing-composer-content--one-way)) |
| Drop cached rows on `session:history_changed` | `web-ui/src/hooks/evictOnHistoryChange.ts` |

- Running, queued, cancelled and steered rows have no icons. Agent replies have Fork only.
- Busy chats dim the icons. A dimmed icon says why (tooltip; toast on touch).
- No `meta.revert` means no checkpoints: no Revert icon.
- A `plan_changed` reply refreshes the list; rows with an unchanged verdict keep their tick.

## Limits

- Not covered: Terminal mode, `pi`, `HEAD`, the index, commits, ignored files, submodule contents, files outside the folder.
- Fork never touches files. Sent review comments stay sent after a Revert.
- Turns copied into a fork have no file checkpoints, so no Revert: the folder is shared, and undoing them would undo the source's work.
- Edits made by background work after a turn ended count as someone else's.
- A second Revert replaces the first Undo. Scheduled sends and agent messages do not end Undo.
- While Undo is offered, mode, account and channel switches are refused, as is a reset that carries history. A plain "start fresh" drops Undo.
- While a Revert or Undo is unfinished, every reset is refused.
- Never log message, draft or file bodies: ids, counts and lengths only.
