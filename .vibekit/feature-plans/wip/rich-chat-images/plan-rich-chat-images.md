<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: Images in the Rich Chat transcript

> Assistant markdown images (`![alt](src)`) render inline in Rich Chat: the server's existing read gates decide which local files are readable; everything unreadable shows a labelled placeholder, never nothing.

**Issue:** rich-chat-images
**Branch:** `rich-chat-images`
**Status:** WIP
**PRD:** skipped (chain `plan-implement`; scope decisions are in Key Decisions)

**Reference files:**
- Markdown image today: `web-ui/src/components/preview/MarkdownView.tsx:110-163` (`MarkdownImage`), `:258-260` (`img` override), `:276-282` (`<ReactMarkdown>`)
- Chat renderer: `web-ui/src/components/chat/StreamingMarkdown.tsx`; assistant call site `TextMessage.tsx:108`
- Client: `web-ui/src/api/client.ts:1077` (`getFileBlob`), mock `api/mock.ts:1625`
- Server gates (unchanged): `rust/vst-routes/src/artifact_gate.rs:97-130`, `artifact_response.rs`
- Reused: `web-ui/src/components/background/objectUrlLru.ts` (`ObjectUrlLru`), `components/artifacts/artifactsStore.ts`, `useArtifactsSync.ts:29-34`, `preview/ImageZoomOverlay.tsx`
- Prompt: `rust/vst-agents/assets/agent-subagent-richchat.md:99-104`

---

## Problem & Concept

- An agent linked screenshots (`indent-now.png`, `/private/tmp/claude-501/<...>/scratchpad/indentB-14.png`) in a markdown table; the chat showed no images.
- Cause 1: `getFileBlob` strips the leading `/` (`client.ts:1078`) and `resolveImagePath` does too (`imageFile.ts:34`), so absolute paths become bogus repo-relative ones and 404.
- Cause 2: react-markdown's default URL transform blanks `data:` and `file:` sources (`react-markdown/lib/index.js:421-444`), and `MarkdownImage` renders `null` for an empty/failed source (`MarkdownView.tsx:115,134,151`): the user sees nothing and no reason.
- Cause 3: Playwright-written files are not auto-registered as artifacts, and the prompt does not say how to make an image show.
- Success: every reference renders or shows a one-line reason; bytes still flow only through the two existing server gates.

## Out of Scope

- Any daemon, route, wire (`vst-types`, `api/types.ts`) change; no new outside-root read path.
- Auto-registering files at render time.
- Images in user bubbles, thinking blocks, task output (they keep `MarkdownImage`); the HTML iframe (`HtmlBlock`, `data:`-only) is untouched.
- Guessing paths (suffix/basename matching of unknown relative paths).
- Mobile app code (separate repo): contract note only.

## Requirements

| # | Requirement |
|---|-------------|
| 1 | `http(s):` / protocol-relative sources render directly with `referrerPolicy="no-referrer"` |
| 2 | `data:image/*` sources render (newly: needs a `urlTransform`, Decision 3) |
| 3 | A local path (relative, or absolute) is fetched with `getFileBlob`; the server gate decides (in-root, or live artifact row, else 403) |
| 4 | Relative paths resolve against the scope root (worktree, or project for a direct session) |
| 5 | Every failure renders a placeholder with a reason, never `null`; empty / `file:` / other schemes → "Unsupported image address" |
| 6 | A placeholder caused by 403/404 retries when the scope's artifact rows change (agent runs `vst artifact add` after linking) and on click |
| 7 | Click or Enter/Space opens `ImageZoomOverlay` (phone pinch/pan comes from it) |
| 8 | No layout jump on remount: cached blob URL + natural size; loading reserves a fixed-height box |
| 9 | `image/svg+xml` never becomes a `blob:` URL (rendered via `data:`) |
| 10 | Only the assistant `TextMessage` opts in (`chatImages`); other `StreamingMarkdown` users and the file preview are unchanged |
| 11 | Find-in-chat, `img.markdown-img` selectors and valid `<p>` nesting hold |
| 12 | Prompt tells agents how to make an image appear |

## CUJs

| CUJ | Steps | Result |
|-----|-------|--------|
| Happy | agent writes `shots/a.png` in the worktree, replies `![a](shots/a.png)` | image inline, click zooms |
| Registered outside | agent runs `vst artifact add /private/tmp/x/b.png`, replies `![b](/private/tmp/x/b.png)` | image inline |
| Late registration | reply arrives first (placeholder "Not shown — run `vst artifact add <path>`"), artifact added after | placeholder flips to the image without reload |
| Error | unregistered / deleted / over cap / `file:` link | labelled placeholder per table below |

---

## Change Map

```
web-ui/src/components/chat/images/
  ChatImage.tsx          + inline image / placeholder
  chatImage.css          + sizing, placeholder
  chatImageCache.ts      + URL LRU + size + TTL
  useChatImage.ts        + load/retry state
  chatImageSrc.ts        + pure src classify
web-ui/src/components/preview/
  MarkdownView.tsx       ~ renderImage + urlTransform
web-ui/src/components/chat/
  StreamingMarkdown.tsx  ~ chatImages prop
  TextMessage.tsx        ~ passes chatImages
web-ui/src/api/
  client.ts              ~ getFileBlob absolute flag
  mock.ts                ~ same signature
rust/vst-agents/assets/
  agent-subagent-richchat.md  ~ Images section
rust/vst-agents/src/
  prompt_builder.rs      ~ prompt test
scripts/demo-seed/
  seed_rich.py           ~ image-reply scene
docs/
  CHAT-IMAGES.md         + contract note
```

`+` new · `~` modified.

| Today | After this plan |
|-------|-----------------|
| Absolute / artifact / `data:` image → blank | renders |
| Failed fetch → nothing | placeholder with reason |
| Remount refetches and jumps | cached URL + size |
| Agent not told how to show images | prompt explains |

---

## Research

- Verified by probe in the dev sandbox (Linux container): `GET /worktrees/ldoc-1/files/%2Ftmp%2Fprobe-out.png` → 200 `image/png` once `vst artifact add /tmp/probe-out.png` ran, 403 before; the same encoding for an in-root absolute path → 200; `%2Fetc%2Fpasswd` and `..%2F..%2Fetc%2Fpasswd` → 403. So the existing `get_file` gate (`artifact_gate.rs:97-130`) is the single authority and needs no client-side row lookup.
- `files//abs` (double slash) also works; `%2F` is chosen because proxies may collapse `//`.
- Server canonicalizes the target (`artifact_gate.rs:62-72`), so `/tmp` vs `/private/tmp` is handled server-side.
- `eligibility.rs:98-111`: outside the root any extension is an eligible artifact.
- `reader.rs:200`/`file_serving.rs:95`: `.svg` is served as `image/svg+xml`; a `blob:` URL is same-origin with the app.
- `artifactsStore.ts:10,237` + `useArtifactsSync.ts:29-34`: rows load per scope on first need and update live; `applyUpserted` ignores unloaded scopes (so a failed image must call `ensureArtifactScope`).
- `objectUrlLru.ts`: bounded, pin/unpin, revoke-once — reused instead of a new LRU.
- `ThinkingBlock.tsx:97`, `TaskOutputLog.tsx:188` also use `StreamingMarkdown`.
- `agent-subagent-richchat.md:99`; `shell_effects.rs:1346` pins words in the same asset.

## Key Decisions

| # | Decision | Where |
|---|----------|-------|
| 1 | Client-only; local bytes come solely from `getFileBlob` → `get_file` (AGENTS.md "Artifacts": no third outside-root path) | `images/useChatImage.ts` |
| 2 | `getFileBlob(scopeId, path, scope, { absolute: true })` requests `files/${encodeURIComponent(path)}` (one segment, `%2F`); default behaviour unchanged | `api/client.ts:1077` |
| 3 | `MarkdownView` gets opt-in `renderImage` and, only with it, `urlTransform` allowing `data:image/*` on `img` nodes, else `defaultUrlTransform`; file preview unchanged | `preview/MarkdownView.tsx:276` |
| 4 | `StreamingMarkdown` gets `chatImages?: boolean` (default false); only `TextMessage.tsx:108` passes it | `chat/StreamingMarkdown.tsx` |
| 5 | Cache = `ObjectUrlLru(48)` + side map `{w,h,at}`; every entry expires after 30 s (a regenerated file at the same path refreshes); mounted images pin their key | `images/chatImageCache.ts` |
| 6 | SVG blobs → `data:` URL via `FileReader`, cached as a string; never `blob:` | `images/useChatImage.ts` |
| 7 | Retry: on a failed local source with reason `forbidden`/`notFound` call `ensureArtifactScope`, select the scope's `rows` and re-fetch when they change; plus click-to-retry | `images/useChatImage.ts` |
| 8 | All markup is `span`/`button` (`display:inline-block`) so it is valid inside `<p>`; keep class `markdown-img` on the `<img>` | `images/ChatImage.tsx` |
| 9 | Sizing: `max-width:100%`, `max-height:min(480px,70vh)`; in table cells `max-width:260px`; loading box 96 px high | `images/chatImage.css` |
| 10 | Remote URLs stay allowed (existing behaviour) + `no-referrer`; residual risk (an injected agent can make the browser request a URL) noted, not widened | `images/ChatImage.tsx` |
| 11 | Missing `api` or scope id → placeholder for local sources (remote still renders) | `images/useChatImage.ts` |
| 12 | Mobile: no wire change; contract note | `docs/CHAT-IMAGES.md` |

---

## Design Details

### In-process contracts

```ts
// chatImageSrc.ts
type ChatImageSrc =
  | { kind: "remote"; url: string }                       // http(s), //host, data:image/*
  | { kind: "local"; path: string; absolute: boolean }    // decoded, ?#-stripped
  | { kind: "unsupported" };                              // empty, file:, other scheme, data:non-image
function classifyChatSrc(src: string | undefined): ChatImageSrc;

// useChatImage.ts
type ChatImageReason = "notArtifact" | "notFound" | "forbidden" | "tooLarge" | "unsupported" | "decode" | "network";
type ChatImageState =
  | { state: "loading" }
  | { state: "ready"; url: string; w?: number; h?: number }
  | { state: "failed"; reason: ChatImageReason; retry: () => void };
function useChatImage(args: { src?: string; api: ApiInstance | null; scopeId: string | null; scope: FileScope }): ChatImageState;

// chatImageCache.ts
getCached(key): { url: string; w?: number; h?: number } | null
putCached(key, url, size?): void ; pin(key): () => void ; resetChatImageCache(): void  // test hook

// MarkdownView.tsx
renderImage?: (p: { src?: string; alt?: string }) => ReactNode   // must be referentially stable (memo deps)
```

### Resolution

```mermaid
flowchart TD
    S["src"] --> C{classify}
    C -->|remote| R["img src direct"]
    C -->|unsupported| U["placeholder"]
    C -->|local| F["getFileBlob(scopeId, path, scope, absolute?)"]
    F -->|image/* blob| OK["ready"]
    F -->|svg| D["data: URL"] --> OK
    F -->|403 / 404| P["placeholder + ensureArtifactScope"]
    P -->|rows change / click| F
    F -->|422 / non-image| X["placeholder"]
```

### Failure → reason text

| Cause | Reason | Text |
|-------|--------|------|
| absolute path, 403 | `notArtifact` | "Not shown — run `vst artifact add <path>`" |
| relative path, 403 | `forbidden` | "Image can't be shown" |
| 404 / 410 | `notFound` | "Image not found" |
| 415 / 422 / non-image blob | `tooLarge`/`unsupported` | "Image too large or unsupported" |
| `<img onError>` | `decode` | "Couldn't load image" |
| fetch/network error | `network` | "Couldn't load image" |
| empty / `file:` / other scheme | `unsupported` | "Unsupported image address" |

### Boundaries (existing, unchanged)

| Boundary | Contract |
|----------|----------|
| UI → `GET /worktrees/:id/files/*path` or `/projects/:id/files/*path` | 200 image bytes (`image/*`); 403 `Access denied…`; 404; 422 (`worktrees.rs:1790`) |
| UI → `GET /…/artifacts` (store) | rows `{id, path, inRepo, lastWrittenAt}`; `artifact:upserted` WS events |
| Data model | none persisted; module cache only |

## Files & Phase Impact

| File | Change | Phase |
|------|--------|-------|
| `web-ui/src/components/chat/images/chatImageSrc.ts` | classify | 1 |
| `web-ui/src/components/chat/images/chatImageCache.ts` | cache | 1 |
| `web-ui/src/components/chat/images/useChatImage.ts` | hook | 1 |
| `web-ui/src/api/client.ts`, `api/mock.ts` | `absolute` option | 1 |
| `web-ui/src/components/chat/images/ChatImage.tsx`, `chatImage.css` | UI | 2 |
| `web-ui/src/components/preview/MarkdownView.tsx` | `renderImage`, `urlTransform` | 2 |
| `web-ui/src/components/chat/StreamingMarkdown.tsx`, `TextMessage.tsx` | `chatImages` | 2 |
| `rust/vst-agents/assets/agent-subagent-richchat.md`, `src/prompt_builder.rs` | prompt + test | 3 |
| `scripts/demo-seed/seed_rich.py` | image scene in `ldoc-1-m` | 3 |
| `docs/CHAT-IMAGES.md` | contract | 3 |
| tests: `images/{chatImageSrc,chatImageCache,useChatImage,ChatImage}.test.ts(x)`, `chat/StreamingMarkdown.test.tsx`, `chat/ThinkingBlock` case | tests | 1-2 |
| `rust/vst-routes`, `vst-artifacts`, `vst-types`, `api/types.ts` | Unchanged | — |

---

## Implementation Checklist

### Phase 1 — pure logic, cache, hook, client flag
- [x] 1.1 `chatImageSrc.ts`: `classifyChatSrc` (decode segments, strip `?#`, `file:`/unknown scheme/empty → unsupported, `data:image/` ok, `data:` other unsupported)
- [x] 1.2 `chatImageCache.ts`: wrap `ObjectUrlLru(48)`, size/TTL map (30 s), `pin`, `resetChatImageCache`
- [x] 1.3 `client.ts`/`mock.ts`: optional 4th arg `{ absolute?: boolean }`
- [x] 1.4 `useChatImage.ts`: fetch, SVG→data URL, reason mapping via `ApiError.status`, `ensureArtifactScope` + rows-change retry (guard `api.listArtifacts` absent), cancel on unmount
- **Verify phase 1:**
  - [x] 1.T1 `cd web-ui && npx vitest run src/components/chat/images/chatImageSrc.test.ts` — remote, `//h/x.png`, data:image, data:text, abs, rel, `./x`, `%20`, `?v=1`, `#frag`, `file:///x`, empty, `C:\x`
  - [x] 1.T2 `cd web-ui && npx vitest run src/components/chat/images/chatImageCache.test.ts` — hit, TTL expiry, pinned entry not revoked on eviction, revoke once
  - [x] 1.T3 `cd web-ui && npx vitest run src/components/chat/images/useChatImage.test.tsx` — rel ok; abs calls `absolute:true`; 403 abs → `notArtifact`; row upserted after mount → ready; 404; svg → `data:` (no `blob:`); non-image blob → unsupported; no api → failed; reset cache + `useArtifactsStore.getState().reset()` in `beforeEach`

### Phase 2 — UI + wiring
- [x] 2.1 `ChatImage.tsx` + `chatImage.css`: span/button markup, skeleton, placeholder + retry, cache size → `width/height` attrs, pin on mount, `ImageZoomOverlay`, `onError` → `decode`
- [x] 2.2 `MarkdownView.tsx`: `renderImage` replaces the `img` override when set; `urlTransform` only then; add to `markdownComponents` deps
- [x] 2.3 `StreamingMarkdown.tsx`: `chatImages` prop → stable `useCallback` renderer; `TextMessage.tsx:108` passes it
- **Verify phase 2:**
  - [x] 2.T1 `cd web-ui && npx vitest run src/components/chat/StreamingMarkdown.test.tsx src/components/chat/MessageList.test.tsx src/components/preview` — existing image tests (`StreamingMarkdown.test.tsx:79,89`, `MessageList.test.tsx:1269,1280`) stay green
  - [x] 2.T2 `ChatImage.test.tsx` + `StreamingMarkdown.test.tsx` additions: abs artifact renders; each placeholder text; Enter opens overlay; remount does not refetch (cache); `data:image/png` renders; `file:` placeholder; image in a table cell and in a paragraph (no `validateDOMNesting` console error); find marks still highlight surrounding text; `ThinkingBlock` image still uses `MarkdownImage`
  - [x] 2.T3 `cd web-ui && npx tsc --noEmit && npm run lint`

### Phase 3 — prompt, seed, docs, browser verification
- [x] 3.1 Prompt Images section: relative path for repo files; absolute path after `vst artifact add` for others; `data:` ok; max ~10 MiB (`IMAGE_CAP_BYTES`, `reader.rs:17`); keep the words pinned by `shell_effects.rs:1346`
- [x] 3.2 `prompt_builder.rs` test `rich_chat_prompt_documents_chat_images` (asserts `vst artifact add` and the cap in the Rich Chat asset)
- [x] 3.3 `seed_rich.py`: `ldoc-1-m` gets an assistant message with relative image, absolute outside path, unregistered path, missing path, remote, table of images
- [x] 3.4 `docs/CHAT-IMAGES.md`: resolution table, failure table, mobile note
- [x] 3.5 Sandbox: `scripts/dev-sandbox.sh down` + drop volumes (reseed), `up --port=7100`; create `/tmp/chat-img/*.png` in the container and `docker exec -e VST_SPAWN_TOKEN=ldoc-1-m -e VST_SESSION=ldoc-1-m -e VST_WORKTREE=ldoc-1 -e VST_PROJECT=luminary-docs <container> vst artifact add /tmp/chat-img/b.png`
- **Verify phase 3:**
  - [x] 3.T1 `cd rust && nice cargo test -p vst-agents rich_chat_prompt` (or in the sandbox container)
  - [x] 3.T2 browser, desktop 1280 and phone 390 (real touch viewport): all images render, placeholders read well, late `vst artifact add` flips a placeholder, zoom opens/closes, no horizontal overflow, scroll away/back without jump
  - [x] 3.T3 `git diff --stat` shows no `rust/vst-routes|vst-artifacts|vst-types` or `api/types.ts` change
