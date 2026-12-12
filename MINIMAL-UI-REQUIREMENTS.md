# Minimal UI — requirements & invariants (verification checklist)

Source of truth for verifying the `minimal-ui` branch. Status and where things live: `MINIMAL-UI.md`.
Each line is a checkable requirement. "Owner" = the user who asked for the change.

## Environment (for verifiers)
- Sandbox: http://localhost:7101 (Docker dev sandbox, hot-reloads `web-ui/src`). Do not restart it unless it is down
  (`scripts/dev-sandbox.sh up --port=7101`). Never `pkill`/`killall`; kill only PIDs you started.
- Desktop check: open `http://localhost:7101/health`, replace the body with a same-origin `<iframe>` (1440x900,
  `transform: scale(0.42)`) and inspect via `iframe.contentDocument`. Phone: a 390x844 iframe.
- Reduced motion cannot be emulated from the page for CSS; JS paths can be checked by overriding the iframe's
  `matchMedia`. Say which checks were JS-only.
- Rich Chat agents in the sandbox do answer (claude is signed in). Creating agents/worktrees in the sandbox is fine.

## Repo invariants (AGENTS.md — must never regress)
- I1 TerminalPane / agent panes never remount on layout transitions (tools toggle, orientation, fullscreen,
  draft -> live). `Layout.test.tsx` agent-mount test stays green.
- I2 Tools rail stays a sibling of the main column; the actions chip (Search, "...", toggle) renders once, is never
  re-parented, and whatever row sits under it reserves its width via a host.
- I3 Session status always resolved as `sessionStates[id] ?? session.state`; no new `.lifecycleState` reads.
- I4 Draft promotion: the client navigates off the HTTP response; animation must not delay (beyond one frame) or
  reorder that navigation, and must never drop it (no hang if View Transitions are unsupported or skipped).
- I5 No bare hex colours; tokens only. Status-indicator files unchanged unless `docs/STATUS-INDICATORS.md` changes.
- I6 `npx tsc --noEmit -p .` and `nice npx vitest run` (from `web-ui`) pass; `npx eslint web-ui/src` 0 errors and
  no new warnings.

## Items
1. Projects-header filter lives in the "..." menu ("Hide done" checkbox item); no separate filter button.
2. Pinned rows: worktree glyph (`WorktreeIcon`) for worktrees, agent glyph for direct sessions; status dot after
   the name; same on phone and desktop.
3. Limit slots have a subtle token background (`color-mix` of `--fg-primary`).
4. No refresh/cycle glyph in the limit slots' countdown.
5. Account initial on a limit slot only when the account is NOT the System login (`id === "system"`).
6. Tools pane content only when there is content:
   - 6a Tools pane open + no content (no file/artifact tab or peek; no selected commit in Commits) + a sub side-panel
     (file tree, search, outline, references, artifacts, commits list) open: the content column is not shown; the
     sub-panel keeps its normal width; the tools pane shrinks to exactly that width; the agent gets the space.
   - 6b No content + sub side-panel closed: no empty content area (desktop: pane collapses, rail stays).
   - 6c Content appears -> the user's own split comes back; content gone -> shrinks again. The user's saved split is
     never overwritten by the auto-shrink.
7. Composer motion (see "Motion" below).
8. File edit blocks in direct agents (no worktree) show an "Open file" button that opens in the project tools pane.
9. Tools pane default: a new worktree starts with the tools pane CLOSED; creating a new agent in an existing
   worktree, or a new direct agent in a project, never toggles that context's tools pane.
10. Tools pane slide (M12): a programmatic open/close of the tools pane (the toggle) slides it in from / out to the
    right edge (phones: the top edge), in every shape: content + list, list only (no content: the fitted pane and the
    desktop window rail), content only. The pane's content keeps one size and is clipped (never squished or
    reflowed); the agent pane resizes with it in the same frames and nothing jumps when it ends. A toggled list
    (Files/VCS) inside an open pane slides the same way (beside content: the list itself; list only: the fitted
    pane). The content column coming or going inside an open pane (the first file opening, the last one closing:
    list only <-> list + content, or nothing <-> content) changes the pane's size with only the content column
    moving: the docked list (and the rail) keep their size and position on every frame, the content is revealed /
    covered on the agent's side (the content box is anchored to the pane's far edge) and the leaving content stays
    shown until covered. Where the list's own docking or clamp differs between the two layouts (a stacked list in a
    side-by-side split or the reverse; a phone pane narrower than the list, or the phone's half-pane default list
    size) the list holds its size during the slide and takes the other one at the end. What animates is decided by
    one state machine (`components/layout/toolsPaneMachine.ts`: shapes, causes, a transition table; anything not in
    the table snaps), run by `useToolsSlide`. Duration/easing `--vs-dur-move` /
    `--vs-ease-move`; reduced motion = instant. Interruptible (a toggle
    mid-slide reverses from where it is). Only toggles and the content column coming / going animate: a drag, a
    context / tab switch or a restored layout snap.
    Owner: `components/layout/useToolsSlide.ts` (pure math `toolsSlide.ts`) drives `!important` px overrides
    (`data-tools-slide`, `--ts-*` in `workspace.css`) over the library's / the fit's layout, which it never
    rewrites; the list slide lives in `DockedListLayout`. Never remounts the agent pane; the chip never moves.
    Opening always lands on a usable size (the orientation's saved expand size or the default 60): a split flip
    never carries a collapsed layout into an open pane.

## Motion (item 7) — current owner direction
Tokens (`web-ui/src/styles/tokens.css`, `--vs-*`) are the starting values; they may be tuned.
- M1 New draft: the draft composer rises `--vs-rise-enter` while fading in (`--vs-dur-enter`, `--vs-ease-out`).
- M2 The draft composer box is exactly the chat composer's width (chat column `--chat-col-w`, 16px gutters,
  8px on phones).
- M3 Draft -> live must feel like THE SAME composer. The cards above the composer (the draft card: summary, project,
  worktree, branch, base rows, error) collapse INTO the composer WHILE it moves down to the chat composer's position:
  one motion, one easing (`--vs-ease-move`), collapse and move start on the same frame and end together. The cards keep
  their background, border, radius, blur and text until they have collapsed: no separate background-loss step, no
  opacity fade on the cards. Their bottom edge is the composer's top edge on every frame and their height goes to 0,
  clipped by the card box itself (the card slides into the composer). The logo and caption above the card ride on its
  top edge and fade out (they are not the cards). Never collapse first, then move.
  NO CROSS-FADE, EVER: at no moment may two composer images be blended (no old/new opacity swap, no plus-lighter, no
  opacity ramp between a draft snapshot and a chat snapshot, no page-level cross-fade showing over or behind the
  composer). The composer is ONE visual object for the whole transition: only the live chat composer's image is shown,
  at full opacity from the first frame, and the page itself does not cross-fade. Wherever the draft and chat composers
  differ the difference is DISCRETE and per element: a show/hide (Start -> Send; Rich Chat/mode chips -> model chip,
  Schedule, Stop) or a text change (the hint text, the placeholder). A short fade of that one small element only is
  allowed (the typed prompt -> the chat placeholder during the pre-move step; a shortcut bar with no counterpart, late
  in the move); a fade of the whole composer is not. Everything else (shell background, border, radius, shadow, blur,
  padding, font, the placeholder's position, the attach button, the shortcut bar's rect) is pixel-identical.
  The composer keeps its chrome the whole time (the hint row, the attach button, Start -> Send and the shortcut bar
  below the box stay visible) and its width never changes during the move. The shortcut bar travels with the composer
  onto the chat's hint bar. The draft's chrome matches the chat's (same placeholder, button sizes and positions, also on
  phones; touch targets are invisible 44px hit areas). No visible jump, flash, double composer, or layout snap at the
  end. At Start press the card keeps its look; only the pinned composer grows over the card's side and bottom gutters
  (so it is already the chat composer's width), Start keeps the chat's disabled Send look, and the prompt gives way to
  the chat placeholder; if the start response arrives before that ends, the
  navigation waits only for its remaining time (at most `--vs-dur-collapse`), the one bounded exception to I4's "one
  frame". Tab drafts (a worktree's / project's "+") included: their slot switch runs inside the transition too.
- M4 The sent message (both the first message after draft -> live AND a normal send in an existing chat): the new
  user bubble appears in its final place and only SUBTLY rises (a few px, e.g. `--vs-rise-reply`-sized) while
  fading in, then settles. It must NOT fly from the composer to its place in the chat. With an M5 anchor scroll the
  bubble stays hidden while the older content scrolls up and appears once the scroll has (all but) settled.
- M5 Existing chat send: the new bubble's top is anchored at `--vs-anchor` (50%) of the viewport via a tail spacer +
  `scrollTop` tween with `--vs-ease-move`; the reply grows below; the view follows once the reply reaches the bottom.
  Never a `transform` on `.chat-message-list`.
- M6 Empty chat: the first message sits at the top; the reply grows below; follow the bottom once content overflows.
- M7 Reduced motion: no movement; opacity only (`--vs-dur-reduced`); scrolls jump. Draft -> live under reduced motion is an instant swap
  (no transition: a page cross-fade would blend the two composers, M3); the first message still only fades in.
- M8 Without View Transitions support (if used): no animation, identical layout and navigation.
- M9 Works at desktop and phone widths, and for both new-worktree and existing-worktree/direct-agent drafts.
- M10 A send causes no transient element or layout flash above the composer: no "Queued" tray row, dock height
  change or composer movement for a message that is dispatched at once (only a turn that really waits behind a
  running one is shown queued). Root cause: the daemon does not broadcast an immediately dispatched turn as queued
  (`enqueue_full`). The client shows exactly the daemon's queue (no `turnState` heuristic: a `Result` reads `idle`
  while real turns still wait behind it, and those must stay visible).
- M11 Streaming assistant text (Rich Chat) is revealed at a STEADY pace, not in the daemon's delta bursts. Only the
  live tail of an active turn is paced: its displayed text is a prefix of the received text that advances once per
  animation frame at word granularity (never inside a word: it ends after whitespace; the unfinished last word waits
  for its next delta), at a base pace (`--vs-reveal-wps`, 40 words/s) that speeds up in proportion to the backlog
  when new text arrives, so the display never trails the received text by more than `--vs-reveal-max-lag` (300ms),
  and never stalls (with no new data it finishes the backlog at the base pace). The full text shows at once when the
  turn ends or the message stops being the live tail. Nothing replays: a row first mounted with more than its first
  delta (history, reload, virtualization remount, scroll-back, fork, edit) or remounted shows all it has. Reduced
  motion (M7, CSS or the JS check): no pacing, text as received. Thinking blocks: paced the same way while open and
  live; opening one mid-stream shows what is there at once. Soft fade: each newly revealed word fades in (opacity
  0 -> 1 over `--vs-stream-fade`, 200ms, ease-out) with a blur (`--vs-stream-blur`, 3px) that clears with it. Only
  the pacing reveal produces fresh words: history, reloads, remounts, scroll-back, fork, edit and the full text shown
  at the turn's end never fade, and reduced motion has no fade, blur or smoothing. A word fades once, from the frame it
  was revealed: the renderer wraps only text younger than the fade (one span per text node per reveal step, so a
  catch-up burst stays a handful of spans), each span's Web Animation (opacity + filter, compositor-run) is pinned to
  its reveal time, so a span re-created by a re-parse resumes where it was and a reused span restarts only for a newer
  word; older text is plain and can never replay. A word split by inline markup (bold, inline code, a link) fades as
  one. Code blocks, tables, html and mermaid segments do not fade per word. The fade runs before find marks (marks nest
  its text), and the turn's end renders no spans: the message's DOM then equals a whole render of it (blocks keep the
  "\n" a whole render puts between top-level elements). No block rise, no caret. Copy, find,
  html/mermaid segments (shown once complete, as before) and the outline use the full received text. Scroll follow
  (M5/M6) follows the revealed height, once per height change, never backwards. Smooth line scroll: while a turn is
  live, a follow step of a line (up to 48px) eases toward the new end instead of snapping (`followScrollTop` in its eased
  mode: per frame `pos += (target - pos) * (1 - exp(-dt / --vs-follow-tau))`, 130ms, frame-rate independent, from its
  own float position, compared with its last write); it is the same single follower and tween slot as the glide, so
  the other writers stand down while it runs, a reader's scroll or any navigation jump ends it, and a gap over 48px
  inside it becomes the capped glide; the browser clamping the view to a shrunk end does not end it; a session still
  opening, a load or reduced motion snap as before. A whole block that lands at once
  (a diagram, an html card: a follow step over 48px) glides there at a capped speed (`followScrollTop`: speeds up 8px a frame, at most 48px a frame, eases out, re-reads the target each frame so height that lands late only lengthens it; a reader's wheel/touch/key or another writer such as a find jump ends it) instead of a one-frame jump. Any navigation jump (find, outline, turn keys: `MessageNav.scrollToAnchor`) or a cancelled glide/lift ends the follow until the reader scrolls back near the bottom or sends again; it never pulls the view back. An own send's lift longer than half a viewport snaps the excess, then glides the rest with the usual duration and ease. A width change (phone <-> desktop, a pane resize) reflows the text, so every stored offset is re-derived in the new geometry: a followed send anchor is recomputed (the bubble at `--vs-anchor`, or the reply's end once it reaches the bottom edge) and its tail shrinks to match, so the view is never left over blank tail; an anchor nobody follows is dropped; a reader elsewhere keeps the block at the top edge (a paragraph, list item, code block, not the whole message row) with the same fraction of it above the edge. With no send anchor (a turn started on another device, a subagent wake, or an anchor dropped by a width change), a reader at the live edge is kept there too: content that grows with no `scroll` event (a code block, a diagram landing) is followed, gliding at the same capped speed over gaps of up to two viewports for arriving rows and four for growth seen only by the ResizeObserver; every gap over 48px glides, in or outside a live turn; only a gap past those caps, or any gap in the session's first 1.5 s (opening), is a load and snaps. "Jump to latest" during an own send re-arms the send anchor, so the follow resumes. A shrink (content ending shorter) clamps the position to the new end; that clamp is not a move, so the bubble stays where the anchor put it, with no backward step. A cancelled glide settles the near-bottom state, so the jump button shows whenever the reader is left behind. Who moved the view is decided by one rule: the list's own moves (pin, follow, anchor, lift, restore, every glide frame) go through one writer that records the position; a scroll at that position is ours and never changes the near-bottom state, any other position is foreign (the reader, a navigation jump, the browser clamping) and settles it. Every follow writer settles a pending foreign move before it writes, and a navigation jump leaves the live edge at once, so a jump is never glided back. A find bar left open never moves the view by itself: a re-search caused by the index or content catching up (turn end) only refreshes the count and highlights; only typing a query (its first answer) or Enter/F3 jump. Enter/F3 always navigate to a chosen match, loading its window when it is not loaded; a re-search of the same query never cancels that jump, and a match that still cannot be reached is announced, never silently ignored. A navigation jump (find, outline, turn keys) counts as done only once its target is verified in view: content growing or rows re-measuring in the same frame never undoes it (it is placed again), and a target that cannot be landed is announced like an unreachable match. A jump's position is the view's own from the moment it is written: no restore or follow takes it back, including a jump to the very top. A send never steps backward: when the composer collapses (the viewport grows) before, or in the same frame as, the new message landing, the view holds the position it had when the send was armed, and the first step of the rise starts from there; this also holds when the browser's clamp, the scrollbar appearing (a short chat first overflowing) or a still-running follow of the previous reply lands in that same frame, and the width-change re-derive stands down while an own send is armed, held or lifting (a composer collapse changes the viewport height, not the width). A later send made while an earlier send's lift or hold is still running (back to back, during the reply) never steps the view backward either: its composer collapse clamps the view, and that clamp is neither a reason to end the earlier send's lift or follow nor a position to adopt; the earlier anchor's position is put back before paint and the view ends on the live edge, without "Jump to latest". While matches exist only as "+N new" (revealed but not yet indexed), Enter/F3 have nothing to navigate to; they work once the index catches up at turn end. Results with none chosen yet read "– / N" until Enter/F3 or a click picks one. Reopening find restores the last query quietly (count and highlights, no jump) until Enter/F3 or typing; a selection seed (Ctrl/Cmd+F on a selection) is typed and jumps. An open code block streams at the height it will have once closed (no empty or partial-fence line). A
  closed mermaid fence keeps its code block in place until the diagram has rendered (the diagram renders hidden, out
  of flow), then both swap in one commit: never an empty or shorter frame. Performance: the live message renders its
  finished top-level blocks memoized (`preview/mdBlocks.ts`, same DOM as a whole render) and re-parses only its last
  block per frame, and keeps rendering as blocks after the turn ends (no remount on the turn-end frame); no long task
  is attributable to the reveal. One owner: `components/chat/motion/
  useStreamReveal.ts` (pacing and fresh-range logic pure in `streamReveal.ts`); the fade's rendering is `lib/rehypeFreshWords.ts` (plugin + `syncFreshAnimations`), applied per block by `MarkdownView`.
