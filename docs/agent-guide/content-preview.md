# File previews and content boundaries

[Agent / Coding Guidelines](../../AGENTS.md)

---

## HTML rendering — untrusted HTML only enters an iframe via `htmlDocument.buildHtmlSrcdoc`

**Files:** `web-ui/src/components/preview/htmlDocument.ts` · `web-ui/src/components/preview/HtmlView.tsx` · `web-ui/src/components/browser/PageFrame.tsx` · `rust/vst-agents/assets/agent-subagent-richchat.md`

`.html`/`.htm` file previews and Rich Chat ```` ```html ```` fences are rendered as sandboxed iframes. The sandbox is a layered boundary (iframe `sandbox` flags + a CSP meta + DOMPurify), and **`buildHtmlSrcdoc` is the single audited path from untrusted HTML to an iframe** — no component builds an iframe from raw HTML any other way.

### The invariant

- **The sandbox never gains `allow-scripts` or `allow-same-origin`** (nor `allow-forms`/`allow-top-navigation*`/`allow-modals`). `HTML_IFRAME_SANDBOX` is exactly `"allow-popups allow-popups-to-escape-sandbox"`; `HtmlView.tsx` renders `<iframe sandbox={HTML_IFRAME_SANDBOX}>` with no `allow` and no `src`. Adding any of these flags is the one edit that turns a harmless preview into full script execution — treat it as a security review blocker.
- **Named exception — `PageFrame` (in-app browser):** `web-ui/src/components/browser/PageFrame.tsx` loads a separate `vst-browser` HTTP listener origin (`http://<host>:<port>/<token>/<path>`), never the UI's own origin, and never receives HTML text. It uses `sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"` with no `allow` attribute only after a runtime check refuses a frame URL on the UI origin; bridge messages are origin/docId/focus/rate/schema validated. Comments on the framed page ([In-app browser §5](../IN-APP-BROWSER.md#5-comments-on-rendered-reports-and-pages)) only exchange messages with it; the overlay is drawn by the parent. `HtmlView` (`buildHtmlSrcdoc`) stays strictly locked to `HTML_IFRAME_SANDBOX`; a `PageFrame` failure falls back to it.
- **The CSP meta is always first** in the `srcdoc`, before user content, so a sanitized user `<style>` can never precede or override it. `HTML_CSP` (`default-src 'none'`; `style-src 'unsafe-inline'`; `img`/`font`/`media-src data:`) blocks all network/exfil even if a sanitizer bypass slips through.
- **The DOMPurify instance in `htmlDocument.ts` is private** (`const purify = DOMPurify(window)`) with its own hook — never swap it for the default instance used by `MermaidView`, or the link-rewriting hook leaks into SVG sanitization (and vice-versa).
- **`renderHtml` is only passed by the assistant `TextMessage`** (`StreamingMarkdown.tsx`'s `renderHtml?: boolean`, default `false`). User messages and `ThinkingBlock` never pass it, so an html fence there stays a plain code block.
- **The prompt section's rules stay in sync with the UI's caps and sanitizer:** `rust/vst-agents/assets/agent-subagent-richchat.md` (appended to the Rich-Chat-only `SUBAGENT_MD`, gated by `rich_chat` in `prompt_builder.rs`) tells agents "inline `<style>` only, images only as `data:` URIs, no JS/external assets/forms, keep each block under 256 KiB, http(s)/mailto links only". If `HTML_CHAT_MAX_BYTES` (256 KiB), the sanitizer + `HTML_CSP` allowed set (inline CSS; the CSP limits images to `data:`), or the link rules ever change, that prose must change in the same commit.

### What to watch for

- **A second path from HTML text to a rendered view.** Every new render site for untrusted HTML must go through `buildHtmlSrcdoc` — never `dangerouslySetInnerHTML`, never injecting into app DOM (a sanitizer bypass then becomes app XSS), never adding `allow-same-origin` to measure iframe height (it would give the frame the app's origin). The sole iframe exception is the listener-origin `PageFrame` above, which never receives HTML text.
- **Editing the prompt section without the sanitizer/caps, or vice versa.** The UI lets an agent render exactly what the prompt promises (inline CSS, `data:` images, ≤256 KiB, http(s)/mailto links); they must not drift apart.
- **Size caps have one owner:** `HtmlView.isOverHtmlCap` — callers (`HtmlBlock`; `HtmlView` itself) only call it to pick Source vs Rendered, never re-implement thresholds.

---

## Artifacts — outside-the-root reads go through the artifact allowlist

**Files:** `rust/vst-artifacts/src/paths.rs` (`is_denied`, `is_denied_prefix`) · `rust/vst-artifacts/src/maintenance.rs` (`read_content`, `open_page_file`, `authorize_read`) · `rust/vst-routes/src/artifact_gate.rs` (`gate_read`, `confine_only`, `artifact_open_path`) · `rust/vst-routes/src/worktrees.rs` / `projects.rs` / `vibe_files.rs` (`get_file`) · `rust/vst-lsp/src/manager.rs` (`is_sensitive_path`)

### The invariant

Content outside a worktree root is readable through exactly two gates:

1. A scoped artifact row read through `read_content` — or, for in-app browser pages, a scoped artifact row, **or a file recorded as that row's asset**, read through `open_page_file` — which checks `is_denied` (name patterns and prefix denylist). Page files additionally pass the dot-component, web-file-type, hardened-open and 50 MB gates.
2. A workspace-scoped LSP external-peek token, screened by `is_denied_prefix` on read. The daemon keeps up to 200 tokens per workspace in memory and evicts the oldest when full.

### What to watch for

- **Never add a third outside-root read path.** A new route/WS handler that serves absolute paths must go through
  `ArtifactsHandle::read_content`/`authorize_read` (or `open_page_file` for browser page files).
- **`resolve_inside_*` alone is not a content gate** for artifact paths; gutter, tree and watchers stay confined to
  the root and reject absolute / `..` paths.
- **In-root routes confine via `artifact_gate::confine_only` / `gate_read`;** never call `read_file_response` on an un-gated path.
- **The denylist is canonical and case-folded:** compare canonicalized paths (symlinks resolved) with folding, never the
  user-typed spelling.

---

## Video — byte-range on the file read route, never HTML preview

`FileResponse::Video` (`.mp4`/`.webm`/`.mov`) carries path+len+etag, not bytes. All five handlers (project/worktree/Vibe get-file, two LSP external-file) call the one `vst_routes::file_serving::render_file_response`; `video_range_response` there streams only the requested slice in 256 KiB positional reads (no size cap on videos — `HARD_LIMIT` is for text and images only; only open-ended and suffix ranges are capped at 8 MB; parsing in `file_serving::parse_range`). HEAD reads nothing. Video responses are `Cache-Control: no-cache`, and a matching `If-None-Match` answers `304`. Browsers still reuse a video held under the same URL, so the player asks under its own `?v=` and reloads under a new one when the file watcher (or, outside the root, the artifact row) signals and the file's size or time has changed and then held still (`useVideoFileChanged`); an open comment box then redraws its still. The git line-marks route answers no marks for a video or a working file over `HARD_LIMIT` before reading or diffing it (`worktrees::compute_git_gutter_against`), and the preview does not poll it for videos. The in-root path is re-opened `O_NOFOLLOW|O_NONBLOCK` and its fstat must still match the ETag (else 412). One MIME table: `vst_artifacts::reader::video_mime`. Video is rendered by a `<video src>` pointing at the raw file route (CSP: `media-src 'self' blob:` in `SPA_CSP`; the Tauri CSP in `desktop/src-tauri/tauri.conf.json` is `media-src 'self' blob: http://127.0.0.1:*`, because ticket URLs load from the daemon's loopback origin); it never goes through `buildHtmlSrcdoc`/an iframe.

**Out-of-root video = same rule as chat images.** Inside the root → plain relative path. Outside → only a live artifact (`vst artifact add <abs-path>`): `gate_read` → `Gated::Artifact(id)` → `file_serving::read_gated_artifact` → `ArtifactsHandle::open_video` (same hardened `open_artifact`) → `FileResponse::ArtifactVideo` carrying the validated fd; ranges are positional `read_at` on that fd (`VideoSource::Fd`; a moved video is `Missing`, the hash-move relocation is deliberately not followed), never a re-open by path and never `read_content` (1 MiB text cap). Unregistered → 403 → `VideoPlayer` shows `Not shown — run \`vst artifact add <path>\`` (ticket mode, used by the desktop app and the mock API: minting fails with `ApiError` 403; direct mode, the cookie browser: HEAD probe 403), Retry + bounded auto-retry on artifact-row changes.

**Media tickets (desktop app).** `<video>` cannot send a bearer header, so `POST /{worktrees|projects|vibes}/:id/media-tickets` mints a ticket for `GET /api/media/<ticket>`, which needs no token (`vst-daemon/src/media_routes.rs`, `vst_routes::media_tickets`).

- A ticket stores only which file was asked for; minting and serving both read it through the files route's own `get_file`. Never add a second read path or a second gate.
- Keep it narrow: videos only, desktop token only to mint, refused off-machine (`came_from_off_machine`, shared with the desktop token), only `GET`/`HEAD` of `/api/media/<one segment>` auth-exempt.
- The ticket URL is a credential: never log it or show it (no `href`, `title` or error text).

## File scroll map — one owner, line-index mapping

**Files:** `web-ui/src/components/preview/scrollmap/` · `web-ui/src/hooks/useFileScrollMap.ts`

- **Line-index mapping, not `scrollTop / scrollHeight`:** line positions scale from line numbers, never raw scroll ratio.
- **Never DOM-per-line:** minimap uses chunked summary + canvas; files over `MINIMAP_MAX_LINES` (1,000,000) or `MINIMAP_MAX_BYTES` (25 MB) cap to marks.
- **Single writer:** `useFileScrollMap` owns the setting. The file strip's `FileMenu` and Appearance settings expose it. Status reaches consumers through `onDisplayChange`.
- **Default is the minimap (desktop default); `effectiveScrollMapMode` is the one resolver:** nothing is shown for files that fit; marks are shown for phones (`MOBILE_QUERY`), diffs, files over the cap, panes under `MINIMAP_MIN_PANE_WIDTH` (480px, border-box width) and when the worker is unavailable. Never add a second fallback condition in a component.
- **Scroll map jump contract:** `onJump(line)` puts that line at the top of the view (code line or diff row). Centring is the caller's job (`centeredTopLine`).
- **DOM boundary:** the scroll map reads another component's DOM in exactly two places — `scrollmap/codeLines.ts` (`CodeView` / `CodeLine` rows for the range, plus the diff rows for the thumb range) and `FilePreviewPane.handleDiffJump`. Both diff-side reads use `.diff-line[data-diff-row]` only, never `data-line`: the diff scale is the 1-based flattened hunk-row index (`DiffView`'s `lineRowIndex`, mirrored by `buildDiffMarks`), while `data-line` is the new-file line number — a hunk at line 800 in a 40-row diff would put the thumb off the track. Collapsed hunks render no rows but their indices still count, so never derive a diff row index from the DOM list position. `scrollmap/codeLines.contract.test.tsx` pins both DOMs (incl. a real `DiffView` starting past line 1) and must stay green when those selectors change. The scroll map re-measures on `scroll`, on resize and when the scroller's rows change (a `MutationObserver` in `ScrollMap`), because the code virtualiser mounts rows after the scroll event.

## Agent link chips — one `LinkChip`, ids read as names in chat

Every agent link renders through `web-ui/src/components/links/LinkChip.tsx` (call sites: `MarkdownLink`, `EntityLinks` `AppAnchor` + `ForgeRefLink`, `MentionLink` through `AppAnchor`, `MarkdownView` `ExternalLink`). Kind/hue/icon decisions live in `lib/links/chipKind.ts` (pure, tested); hues are the `--link-*` tokens in `styles/tokens.css` (dark in `:root`, light under `[data-appearance="light"]`).

- The chip label is the link's `children` (selection copy, find marks and streaming spans depend on it), with one exception below. Shorten only with CSS; icon and ↗ are `aria-hidden` + `user-select: none`. The full path + line range, or an entity's name + id, goes in `title`.
- **Exception: a bare session / worktree / project id in chat prose shows the entity's current name.** Only with `LinkContext.entityNames`, which `StreamingMarkdown` sets, and only when the link text is exactly the id. Tool output and file previews keep the id (it is data there, and comments quote file text). A find hit on a hidden id outlines the row.
- Sessions, worktrees and projects resolve through `lib/links/entity.ts` (`useEntity`, `entityLabel`) and draw `EntityIcon`: harness mark (with the status badge on a link), branch, project icon. An unnamed session reads with its place (`feat/x / main`). `MentionLink` gives a sent message's mentions the same chip; the composer chip shares the icon only.
- A project links only by an explicit `vst://project?id=`: its id is an ordinary word, so text is never scanned for it.
- Bare variant (tool rows: `.chat-tool-entry__dir/__pre/__md`) is chosen by CSS ancestor selectors in `linkChip.css`, not a prop; chat lists stay pills.
- Keep the `md-path-link` / `md-entity-link` / `md-link-disabled` class hooks. Unconfirmed commit/session/worktree/project ids, blocked schemes and file links without `api`+`contextId` stay plain text; `#anchor` links stay plain styled links.
- Folder = trailing `/` only. Artifact icon only when cheaply known (absolute path outside `ctx.cwd`, or `row.inRepo === false`). Session badge status = `useSessionStatus`.
