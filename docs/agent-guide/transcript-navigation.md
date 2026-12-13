# Transcript search and navigation

[Agent / Coding Guidelines](../../AGENTS.md)

---

## Transcript search — one insert path, one index owner

**Files:** `rust/vst-store/src/transcript_search.rs` · `rust/vst-store/src/transcript.rs` · `rust/vst-agents/src/json_agent_session/transcript_search.rs` · `rust/vst-store/src/transcript_outline.rs`

- **The index unit is the contiguous text run**, not single delta rows, so words split across streaming chunks match.
- **Single writer path:** all message rows insert via `insert_message` (sole exception: `migrate_jsonl_into_db`), which also indexes in the same transaction. An index failure marks search stale without aborting the insert. A new `INSERT INTO message` fails `guard_single_insert_site`.
- **Lock discipline:** the store mutex is released between backfill chunks; `BACKFILL_CHUNK_ROWS` must not grow (keeps chunks well under rusqlite's 5s timeout). The whole-chat outline is a persisted `turn_outline` table (`turn_outline.rs`, single writer `OutlineWriter`: applied in `insert_message`'s txn only while `caught_up`, else by the read-driven chunked `catch_up_step` under `backfill_within`; fork deletes rows and bumps `revision`; nested `parentToolUseId` calls are never counted) read by `transcript_outline.rs` (`outline_summary` bucketed O(turns), `outline_window` O(limit)); labels are never logged.
- **Stale rebuilds:** `stale = 1` resets `message_fts` and `backfill_next_seq = 0`, then lazily backfills.
- **Privacy:** message/tool bodies are never logged (IDs and counts only).
- **Measured baseline (62 MB session):** 59 → 127 MB, append 0.03 → 0.21 ms, backfill ≈2 s.

---

## Find in chat + turn chain — overlays in the chat viewport

**Files:** `web-ui/src/components/chat/find/` · `web-ui/src/components/chat/outline/`

- **Single nav channel:** `MessageNav` (`messageNav.ts`) is the only API find and outline use to move the list; `useChat` is the only owner of the event window. An outline jump to an unloaded turn goes through `useChat.viewAround` (a detached window: `useLoadLater` pages newer rows in near its bottom via `useChat.loadLater`, which rejoins the live tail once reached), never a fetch of its own. `hooks/useTranscriptOutline.ts` is the single owner of the whole-chat summary (`GET /sessions/:id/transcript/outline`: fixed-size bucketed counts, cached per session, refetched on `ws:open` / `session:fork` / a revision mismatch / a live user turn (debounced); bounded retry only while the index builds) and `hooks/useOutlineWindows.ts` of per-turn rows by index (`.../outline/window`); `mergeTurnOutline` overlays the loaded nodes on them (wire types: the outline types in `rust/vst-types` mirrored in `web-ui/src/api/types.ts`; rows are addressed by turn index and a stale `revision` refetches the summary), and without the endpoint (404, 503 or a non-JSON reply) the rail keeps the loaded window, its cap and the top-of-rail auto-load.
- **Hover never scrolls or fetches:** resting on find results only adds dashed rings or opens the preview; hovering the turn chain only brightens it. The chain's list opens only on press (one pointer-events path with pointer capture: drag scrubs the list, release jumps, a tap leaves a sticky list), a rail wheel, or Enter/Space. A wheel scrub moves the ring and auto-jumps the chat and closes the list once the wheel rests `WHEEL_JUMP_IDLE_MS` (never a rebuilt list); leaving rail + list commits a pending jump only if the session is `WHEEL_ARM_MS` old, a press/arrow/blur/Esc cancels it, and Enter/a click jumps at once. A wheel or drag scrub resting `SCRUB_TOP_LOAD_DWELL_MS` on the top row (or the cap) auto-loads earlier turns through `MessageList.startLoadEarlier` (one in flight and at most `SCRUB_TOP_LOADS_PER_REST` per rest, the auto-jump held until it settles, live trimming held while the list is open). A marked row resting on an unloaded turn fetches its outline window, then its around-window for steps only (`outline/useBeatWindows.ts`, LRU `BEAT_WINDOW_LRU`, stale requests aborted) and shows "Loading steps…" on that row; the scrub never waits for it.
- **Pure marks:** marks are a pure function of `(source, terms)` via `findTerms.ts`; parity is pinned by `rust/vst-store/tests/fixtures/transcript_search_cases.json`. One deliberate exception: the results-list hover ring sets `data-find-peek` on the matching marks imperatively and clears it on leave/unmount.
- **Focusable message viewport:** `.chat-pane__body` carries `tabIndex={-1}`, so a click into the transcript focuses it; the pane-scoped keys (Ctrl/Cmd+F seed-from-selection, F3/Shift+F3, Alt+↑/↓ turn jump, Alt+Enter, the Esc ladder) only arrive while focus is inside the pane; Ctrl/Cmd+F and F3 also fire from the footer/composer, which stays exempt from Alt+↑/↓, Alt+Enter and Esc.
- **Overlay hierarchy:** find bar/results and turn chain mount inside `.chat-pane__viewport`; the find trigger button lives in `.chat-font-overlay`, never in the workspace actions chip.
- **Beats / chain:** beats are a pure client-only second level (`outline/buildTurnBeats.ts`, cap 12 via `mergeBeats`); the chain is one SVG exactly as tall as the viewport, each turn and step at its flat-list position (`chainGeometry.ts`: y↔row, density rule), never one DOM node per turn; every turn's steps are always listed (nothing folds: no chevrons, ←→ or Collapse all) and every row shows its time at the right edge; the open list sits right of the chain, which stays on top, visible and pressable; jumps go through `MessageNav.scrollToAnchor` + `flashAnchor` (`jumpFlash.ts`, the one flash owner); no server or wire change.
