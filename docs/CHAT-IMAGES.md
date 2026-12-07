# Images in the Rich Chat transcript

Assistant markdown images (`![alt](src)`) render inline. Web-only change: no daemon route, no wire type.
Owner: `web-ui/src/components/chat/images/`. Plan: `.vibekit/feature-plans/wip/rich-chat-images/`.

## Resolution

| `src` | Result | Bytes come from |
|-------|--------|-----------------|
| `http(s)://`, `//host/...` | rendered directly (`no-referrer`) | the user's browser |
| `data:image/*` | rendered directly | the message itself |
| relative path (`shots/a.png`) | resolved against the session scope root (worktree, or project for a direct session) | `GET /worktrees/:id/files/*path` |
| absolute path (`/private/tmp/x/a.png`) | requested as ONE encoded segment (`%2Fprivate%2Ftmp%2F...`) | same route; the daemon serves it only if it is inside the root or a live artifact row (`artifact_gate::gate_read`), else 403 |
| root-relative (`/docs/a.png`) | tried as an absolute path first; if the daemon refuses it, retried as `docs/a.png` under the root (legacy form) | same route |
| empty, `file:`, other scheme | placeholder "Unsupported image address" | — |

`image/svg+xml` is shown through a `data:` URL, never `blob:`. Blob URLs are cached (48 entries, 30 s TTL) so virtualised rows do not refetch or jump.

## Failures (never a blank)

| Status | Placeholder |
|--------|-------------|
| 403 on an absolute path | "Not shown — run `vst artifact add <path>`" (a path the artifact denylist refuses shows the same text) |
| 403 on a relative path | "Image can't be shown" |
| 404 / 410 | "Image not found" |
| 415 / 422, non-image body, body over 20 MiB | "Image too large or unsupported" (artifact cap `IMAGE_CAP_BYTES` 10 MiB; the daemon serves in-root files up to the 50 MB file cap, the chat refuses any image body over `CHAT_IMAGE_MAX_BYTES`, 20 MiB, before making a URL from it) |
| network error (retryable) / decode error | "Couldn't load image" |

Every 403 and 404 / 410 placeholder (absolute or relative path) re-fetches by itself when the scope's artifact rows change, at most 3 times per mount of the image (a remounted row starts a new count); the list loading for the first time is not a change. The Retry button always fetches and resets that count. Network and decode errors retry on click only.

## Mobile app (separate repo)

- No contract change: use the same two existing routes (`GET /worktrees|projects/:id/files/<path>`, and `GET /artifacts/:id/content`).
- For an absolute path encode it as a single path segment (`encodeURIComponent`); never send `//` (proxies may collapse it).
- Treat 403 on an absolute path as "not registered", not as a fatal error; re-try when `artifact:upserted` arrives.
- Do not turn `image/svg+xml` into a `blob:`/same-origin URL; use `data:` or an isolated renderer.

An image inside a link (`[![a](x.png)](url)`) renders as a plain `<img>`: the link owns the click, so there is no zoom or Retry button.
