# File previews and content boundaries

[Agent / Coding Guidelines](../../AGENTS.md)

---

## HTML rendering — untrusted HTML only enters an iframe via `htmlDocument.buildHtmlSrcdoc`

**Files:** `web-ui/src/components/preview/htmlDocument.ts` · `web-ui/src/components/preview/HtmlView.tsx` · `rust/vst-agents/assets/agent-subagent-richchat.md`

`.html`/`.htm` file previews and Rich Chat ```` ```html ```` fences are rendered as sandboxed iframes. The sandbox is a layered boundary (iframe `sandbox` flags + a CSP meta + DOMPurify), and **`buildHtmlSrcdoc` is the single audited path from untrusted HTML to an iframe** — no component builds an iframe from raw HTML any other way.

### The invariant

- **The sandbox never gains `allow-scripts` or `allow-same-origin`** (nor `allow-forms`/`allow-top-navigation*`/`allow-modals`). `HTML_IFRAME_SANDBOX` is exactly `"allow-popups allow-popups-to-escape-sandbox"`; `HtmlView.tsx` renders `<iframe sandbox={HTML_IFRAME_SANDBOX}>` with no `allow` and no `src`. Adding any of these flags is the one edit that turns a harmless preview into full script execution — treat it as a security review blocker.
- **The CSP meta is always first** in the `srcdoc`, before user content, so a sanitized user `<style>` can never precede or override it. `HTML_CSP` (`default-src 'none'`; `style-src 'unsafe-inline'`; `img`/`font`/`media-src data:`) blocks all network/exfil even if a sanitizer bypass slips through.
- **The DOMPurify instance in `htmlDocument.ts` is private** (`const purify = DOMPurify(window)`) with its own hook — never swap it for the default instance used by `MermaidView`, or the link-rewriting hook leaks into SVG sanitization (and vice-versa).
- **`renderHtml` is only passed by the assistant `TextMessage`** (`StreamingMarkdown.tsx`'s `renderHtml?: boolean`, default `false`). User messages and `ThinkingBlock` never pass it, so an html fence there stays a plain code block.
- **The prompt section's rules stay in sync with the UI's caps and sanitizer:** `rust/vst-agents/assets/agent-subagent-richchat.md` (appended to the Rich-Chat-only `SUBAGENT_MD`, gated by `rich_chat` in `prompt_builder.rs`) tells agents "inline `<style>` only, images only as `data:` URIs, no JS/external assets/forms, keep each block under 256 KiB, http(s)/mailto links only". If `HTML_CHAT_MAX_BYTES` (256 KiB), the sanitizer + `HTML_CSP` allowed set (inline CSS; the CSP limits images to `data:`), or the link rules ever change, that prose must change in the same commit.

### What to watch for

- **A second path from HTML text to a rendered view.** Every new render site for untrusted HTML must go through `buildHtmlSrcdoc` — never `dangerouslySetInnerHTML`, never injecting into app DOM (a sanitizer bypass then becomes app XSS), never adding `allow-same-origin` to measure iframe height (it would give the frame the app's origin).
- **Editing the prompt section without the sanitizer/caps, or vice versa.** The UI lets an agent render exactly what the prompt promises (inline CSS, `data:` images, ≤256 KiB, http(s)/mailto links); they must not drift apart.
- **Size caps have one owner:** `HtmlView.isOverHtmlCap` — callers (`FilePreviewPane`, `HtmlBlock`) only call it to pick Source vs Rendered, never re-implement thresholds.

---

## Artifacts — outside-the-root reads go through the artifact allowlist

**Files:** `rust/vst-artifacts/src/paths.rs` (`is_denied`, `is_denied_prefix`) · `rust/vst-artifacts/src/maintenance.rs` (`read_content`, `authorize_read`) · `rust/vst-routes/src/artifact_gate.rs` (`gate_read`, `confine_only`, `artifact_open_path`) · `rust/vst-routes/src/worktrees.rs` / `projects.rs` (`get_file`) · `rust/vst-lsp/src/manager.rs` (`is_sensitive_path`)

### The invariant

Content outside a worktree root is readable through exactly two gates:

1. A scoped artifact row read through `read_content`, which checks `is_denied` (name patterns and prefix denylist).
2. A workspace-scoped LSP external-peek token, screened by `is_denied_prefix` on read. The daemon keeps up to 200 tokens per workspace in memory and evicts the oldest when full.

### What to watch for

- **Never add a third outside-root read path.** A new route/WS handler that serves absolute paths must go through
  `ArtifactsHandle::read_content`/`authorize_read`.
- **`resolve_inside_*` alone is not a content gate** for artifact paths; gutter, tree and watchers stay confined to
  the root and reject absolute / `..` paths.
- **In-root routes confine via `artifact_gate::confine_only` / `gate_read`;** never call `read_file_response` on an un-gated path.
- **The denylist is canonical and case-folded:** compare canonicalized paths (symlinks resolved) with folding, never the
  user-typed spelling.

---

## File scroll map — one owner, line-index mapping

**Files:** `web-ui/src/components/preview/scrollmap/` · `web-ui/src/hooks/useFileScrollMap.ts`

- **Line-index mapping, not `scrollTop / scrollHeight`:** line positions scale from line numbers, never raw scroll ratio.
- **Never DOM-per-line:** minimap uses chunked summary + canvas; files over `MINIMAP_MAX_LINES` (1,000,000) or `MINIMAP_MAX_BYTES` (25 MB) cap to marks.
- **Single writer:** `useFileScrollMap` owns the setting. The file strip's `FileMenu` and Appearance settings expose it. Status reaches consumers through `onDisplayChange`.
- **Default is the minimap (desktop default); `effectiveScrollMapMode` is the one resolver:** nothing is shown for files that fit; marks are shown for phones (`MOBILE_QUERY`), diffs, files over the cap, panes under `MINIMAP_MIN_PANE_WIDTH` (480px, border-box width) and when the worker is unavailable. Never add a second fallback condition in a component.
- **Scroll map jump contract:** `onJump(line)` puts that line at the top of the view (code line or diff row). Centring is the caller's job (`centeredTopLine`).
- **DOM boundary:** the scroll map reads another component's DOM in exactly two places — `scrollmap/codeLines.ts` (`CodeView` / `CodeLine` rows for the range, plus the diff rows for the thumb range) and `FilePreviewPane.handleDiffJump`. Both diff-side reads use `.diff-line[data-diff-row]` only, never `data-line`: the diff scale is the 1-based flattened hunk-row index (`DiffView`'s `lineRowIndex`, mirrored by `buildDiffMarks`), while `data-line` is the new-file line number — a hunk at line 800 in a 40-row diff would put the thumb off the track. Collapsed hunks render no rows but their indices still count, so never derive a diff row index from the DOM list position. `scrollmap/codeLines.contract.test.tsx` pins both DOMs (incl. a real `DiffView` starting past line 1) and must stay green when those selectors change. The scroll map re-measures on `scroll`, on resize and when the scroller's rows change (a `MutationObserver` in `ScrollMap`), because the code virtualiser mounts rows after the scroll event.
