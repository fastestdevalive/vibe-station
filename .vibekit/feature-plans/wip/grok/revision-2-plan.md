# Grok Revision 2

- **Status:** Implemented, reviewed, and validated in the isolated Docker environment.
- **Review:** [Fork PR #8](https://github.com/parth-bst/vibe-station/pull/8) and [upstream PR #310](https://github.com/fastestdevalive/vibe-station/pull/310).
- **Deployment:** Jetson runs the verified R1 build. R2 validation ran in isolation.

## Contracts

- Grok manages its own folder trust and workspace settings. If Grok asks for trust on startup, the terminal stays available for the user to answer. VST waits up to two minutes for a ready prompt before pasting the initial task, with delivery bound to the original PTY or tmux pane.
- A new VST Terminal session passes Grok a session UUID and records it once its native history exists. Rich Chat sessions keep using the ACP-provided native identity. Automatic recovery for older sessions requires a recorded native identity.
- Newer Grok versions store Terminal history in `agent-host/sessions/<id>/session.sqlite`. VST reads it through the bounded `grok export` command. The older layout resolves a validated `sessions/**/<id>/updates.jsonl` candidate without traversing directory or file symlinks.
- The cursor remembers the active native turn sequence. Appends import only new turns, and a Rewind or replacement supersedes the corresponding previously imported turns. When sealing, VST can link an existing Rich Chat turn to the native sequence if its prompt and reply uniquely match. Older numeric cursors still advance from their recorded line.
- The store applies supersession, replacement, outline invalidation, and watermark advancement in one transaction. Switching back to Rich Chat invalidates the client's cached transcript so it loads the new visible history.

## Acceptance

1. Start Grok in a new folder. If Grok prompts for trust, check that the user can answer it and the initial task arrives only after the terminal becomes ready.
2. Start in Rich Chat, switch to Terminal, send a new prompt and wait for the assistant reply. Switch back to Rich Chat and verify the prompt and reply each appear once. Repeat the switch and check that the log is unchanged.
3. Rewind a Terminal turn, submit a replacement, and confirm Rich Chat shows the replacement exactly once and omits the superseded turn. Repeat after the original turn was already imported.
4. Verify legacy JSONL rewind with a persisted cursor and confirm an invalid candidate or symlink does not mask a valid native history.


## Review and validation

- The isolated daemon imported a live Terminal prompt and its reply once after switching back to Rich Chat. A second channel round trip kept both counts at one.
- Live Rewind removed an already-imported Terminal turn and imported its replacement once. The earlier Rich Chat turn remained visible, and the replacement persisted after an isolated daemon restart.
- A fresh Grok Terminal session received its initial task and imported the prompt and reply on its first switch to Rich Chat. An empty Terminal also switched to Rich Chat and completed a fresh conversation turn. Fixtures cover approval-dialog readiness and legacy rewinds. The live test folder opened directly, so the interactive trust prompt was verified with the readiness fixture.
- All 22 Grok unit tests passed on the clean upstream branch.
- The Rust agent, route, store, and PTY suites ran. The updated Grok route contract and transcript single-writer guard both passed their regression reruns.
- The web cache regression, typecheck, and lint passed. The full web run reproduced three existing failures in MessageList and FilePreviewPane on the R1 baseline.
- SQLite-backed history currently uses Grok's Markdown export. A literal unfenced role heading in message text can be ambiguous in that format.


## Maintainer review

- ACP setup reads rules from the current session’s prompt file on every establish round. The attempt’s model and effort are applied to that process’s arguments, and `--no-leader` explicitly requests a private process.
- The Grok banner is a startup signal only. Scheduled terminal delivery still has no Grok readiness classifier.
- The legacy importer leaves a partial final JSONL record available to a later read.
- A fresh signed-in Docker probe with Grok 2.0.13 passed ACP `initialize`, `session/new`, and the first prompt using `--no-leader`. A separate ACP process loaded that same disposable ID via `session/load`. Native `grok -r` then recovered the marker from the first prompt using the ACP ID.
- R2 already assigns a stable native ID to new Terminal sessions, supplies a System-login explanation, and leaves folder approval and CLI hook configuration to Grok.

## Rich Chat skill catalog validation

- Tested upstream review revision `746a8983` in the signed-in Docker sandbox with Firefox open before the first prompt. Across three Grok turns, each prompt and reply appeared once, the synthetic skill appeared once in the slash picker, and no skill-list rows appeared live or after browser reload.
- The daemon received three command catalog updates during the test. The browser used the catalog for the slash picker without adding transcript rows. Astra confirmed the display path in code review.
- The reported repeated display did not reproduce. The validation required no code change. The disposable services were stopped and `cargo clean` removed the local Rust build artifacts.
