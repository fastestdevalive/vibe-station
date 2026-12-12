# Minimal UI — status

What the `minimal-ui` branch changed, where it lives and how it was checked. The checkable rules are in
`MINIMAL-UI-REQUIREMENTS.md`. All motion uses the `--vs-*` tokens in `styles/tokens.css` (read live in JS by
`chat/motion/motionTokens.ts`) and is instant under reduced motion.

## Sidebar and limits
1. **Projects filter in the "..." menu** — done. "Hide done" is the first (checkbox) item of the Projects header's
   "..." (`BulkMenu` `leadingItems`); the trigger is "Projects options".
2. **Pinned rows** — done. Worktree glyph (`WorktreeIcon`, now in `components/shared`), agent glyph for direct
   sessions, status dot after the name; same on phone and desktop. Status logic unchanged.
3. **Limit slots** — done. Subtle `color-mix` background (tokens only).
4. **No refresh glyph in the countdown** — done (the popup's "Refresh" button is unchanged).
5. **Account initial only for non-System accounts** (`id === "system"`) — done; covered by `LimitsBar.test.tsx`.

## Tools pane
6. **Content only when there is content** — done. With no file / artifact / commit open, the content column is not
   shown and the pane shrinks to the open list (`ToolsFitContext`: `ToolPanel` reports the px, `Layout` applies them as
   a style override, so the user's saved split is never rewritten). List closed too: the desktop pane collapses to 0
   and the window rail stays. "List open / has content" is one rule, `lib/toolsPaneView.ts`.
9. **Closed by default** — done. A context with no saved layout starts with the tools pane closed; creating an agent
   never changes a context's tools state. `Layout` re-collapses the pane if the library re-applies a default/saved
   size while it is closed (fixes a new worktree showing an empty 60% tools pane), and re-expands it on a split flip.
10. **Slide (M12)** — done. `components/layout/toolsPaneMachine.ts` is a small pure state machine (shapes, causes, a
   transition table; anything not in the table snaps: context / tab / orientation / phone switches, restored layouts,
   drags) that decides what moves; `useToolsSlide.ts` runs it during `Layout`'s render and is the only code that
   applies it, as `!important` px overrides (`data-tools-slide`, `--ts-*` in `workspace.css`) over the library's layout,
   which is never rewritten. Pane toggle: the pane, split handle and window rail slide together, the content clipped.
   Content coming / going: only the content column moves (`data-tools-anchor="far"`); the docked list stays fixed.
   List toggle beside content: the list itself slides (`DockedListLayout`). Interruptible (reverses from the current
   size); no TerminalPane remount (`Layout.test.tsx`). Known limit: where the list is docked or clamped differently in
   the two layouts (a stacked list in a side-by-side split or the reverse; a phone pane narrower than the list), the
   list keeps its size during the slide and takes the other size at the end.
8. **Open-file button on direct agents' file blocks** — done (`activeWorktreeId ?? activeDirectContextId`).

## Composer and chat motion
7. **Draft -> live composer** — done. One composer, one gesture, no cross-fade. At Start the draft card collapses
   around the pinned composer (`draft/promotionCollapse.ts`, WAAPI); the navigation then runs one View Transition
   (`draft/promotionTransition.ts`, styles in `chat/motion/motion.css`) in which the composer glides to the chat's
   composer and the card shrinks into its top edge. The navigation contract is unchanged except one bounded hold (at
   most `--vs-dur-collapse`) when the start response beats the collapse; without View Transitions it is an instant
   swap. Tab drafts are held on screen through the same transition (`usePromotionHold`). Draft saves are blocked
   between Start and its result (no `PATCH .../draft` on a promoted session).
   - **Sent message** (`chat/motion/sendRise.ts`): the bubble appears in place and rises `--vs-rise-sent` while it
     fades in; the list anchors it at `--vs-anchor`.
   - **Send flash (M10)** (daemon): a send to an idle session no longer broadcasts the turn as queued, so no transient
     "Queued" row shows above the composer (`json_agent_session/queue.rs`, two tests).
   - **Streaming (M11)**: steady reveal at `--vs-reveal-wps` with burst catch-up (`useStreamReveal`, pure pacing in
     `streamReveal.ts`), new words fade in with a light blur (`lib/rehypeFreshWords.ts`, one pinned animation per span,
     never replayed), finished blocks are memoized (`preview/mdBlocks.ts`; same HTML as a whole render, so a finished
     message equals a reload). Mermaid diagrams swap in when rendered, open code fences stream at their final height.
     Measured: a ~6,700-word reply streamed with no long tasks, p99 frame 18 ms.
   - **Scroll** (`MessageList.tsx`): one writer of the list's own scroll position (`writeScroll`) and one rule for
     "ours vs the reader's" (`settleScroll`); the live edge is followed with an eased line scroll and a capped glide
     for large growth (`followScrollTop`); a send never steps backward (composer collapse, browser clamp, scrollbar
     appearing, back-to-back sends); a width change keeps the reader's block or the send anchor; find / outline / turn
     jumps land deterministically and are never pulled back (`messageNav.ts`).
   - **Find** (`find/useChatFind.ts`): live "+N new" counts while streaming, a reopened query is quiet until Enter /
     F3, Enter always navigates or says it could not.
   - **Draft text**: text typed before the first draft doc arrives is merged onto it, not overwriting it.

## Not changed (known, pre-existing)
- While a new session spawns, the chat pane shows "Starting…" instead of the composer, so without View Transitions a
  few frames show no composer. Rendering the composer (inert) during spawning would fix it; that is a product decision.
- Leaving for the dashboard and coming back remounts the Rich Chat pane and reopens it at the bottom (same on `main`).
