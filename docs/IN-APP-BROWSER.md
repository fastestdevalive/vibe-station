# In-app browser: decisions and design

How it works, for the desktop shell (macOS, Linux) and the web UI in a plain browser. Phones get the same page view
in the tools pane; there is no other mobile design. **[U]** marks a claim nobody has tested in a real WKWebView yet.

## 1. Scope

| | What | Decision |
|---|---|---|
| **Must** | Agent-made HTML reports render as in a normal browser: scripts, relative assets, external assets | Served from their own origin, shown by "Rendered" in the file preview |
| **Must** | Comment on a rendered report or page | The shared comment kit, wired to the frame (§5) |
| **Must** | A localhost web app is usable inside vibe-station | Reverse proxy, shown in a browser tab (§12) |
| Nice to have | Any external website | **Not built.** Opens in the system browser (§8) |
| Kept from the first round | Agent control through `vst browser` | §7. Built on the same frame |

**Design in one paragraph:** a new crate, `vst-browser`, opens one small HTTP listener per *target*. A target is
either a dev server (proxied) or an HTML document (files read through the artifact gate). Each target therefore has
its own origin, never the UI's. Both UIs show it in the same `<iframe>`, and the listener injects one script for
navigation and tools. No native webview, no CDP, no bundled Chromium.

## 2. What competitors do

The live embedded browsers we looked at (orca, nodeterm, emdash) are Electron, which gets `<webview>` and CDP for free.
open-design serves pages from its daemon and injects a script, which is the pattern that carries over to our webviews.
Where agents get access, it is mostly through a CLI.

## 3. Why an iframe on our own listener

| Option | Plain-browser UI | Tools (picker, console) | Main problem |
|---|---|---|---|
| Iframe straight to the dev server | yes | impossible, cross-origin | `X-Frame-Options`; does nothing for reports |
| Tauri child webview (`add_child`) | **no** | separate implementation over IPC | `unstable` API, drawn above all menus and popovers |
| **Listener + iframe** | **yes** | one injected script | iframe limits (§9) |
| External Chromium over CDP | screencast only | full | not in the app; ~150 MB unless the user's Chrome is used |
| Bundled CEF | no | full | +120–250 MB (estimate) |

WKWebView and WebKitGTK expose no usable CDP, so on our platforms the tools must come from an injected script.
Size: Tauri shell about +0; daemon about +0.3 MB (estimate). hyper and hyper-util are already in `Cargo.lock`.

## 4. HTML reports

### What the user sees

`FilePreviewPane` keeps its **Source / Rendered** toggle (`HtmlModeToggle`), remembered.

- **Rendered** becomes the live page frame: scripts run, relative and external assets load. No "allow scripts?"
  prompt. The protection is the foreign origin and the narrow set of readable files.
- **Size:** the 1 MiB `HTML_FILE_MAX_BYTES` cap no longer applies to Rendered, because the frame loads by URL. Each
  served file is capped at 50 MB, the existing `HARD_LIMIT`. Source keeps its limits, so an artifact cut at 1 MiB no
  longer forces Source.
- **Fallback:** if the listener is unreachable (Cloudflare tunnel, §9), show `HtmlView` with the notice
  "Scripts are off here". This and the preview of an HTML file in a Vibe's folder are the uses of
  `HtmlView variant="file"`. Its CSP loads `data:` images only, so
  `inlineReportImages` first embeds the images of a repo report (its folder and below, 10 MB in total).
- Scripts run as soon as a report is opened, including HTML in a cloned repo, as in a normal browser.
- Reload on file change, keeping the scroll position. "Open in system browser" uses the same URL while the
  document is open.
- Rendered takes comments (§5). Diffs, line jumps and comments on source lines use Source.
  The "Switch to source to comment" banner shows on the fallback.

**Unchanged:** the Rich Chat ` ```html ` fence. It stays on `buildHtmlSrcdoc` with no scripts, its CSP and the 256 KiB
cap. The page frame is a separate component with its own sandbox constant and never receives HTML text.

Reports are served with the charset from the BOM or a `<meta>` in the first 1024 bytes, else UTF-8.

### Which files a report can read

Page scripts can read anything we serve and send it anywhere, because external network access is a requirement.
**The set of served files is the security boundary.** Every request, for the document and each asset, must pass all
of these:

1. **Grant** (below): the file belongs to this document.
2. **No dot component** in the path relative to the grant root. `is_denied` checks patterns on the *last* component
   only, so on its own it would allow `.git/config`.
3. **`vst_artifacts::paths::is_denied`** on the canonical path: `.env*`, `id_*`, `*.pem`, `*.key`, `~/.ssh`, our own
   data home and so on.
4. **Web file types only:** html, css, js, mjs, json, map, wasm, images, fonts, audio, video, pdf, csv, txt, md, xml.
   Other source files and extensionless files are refused.
5. **Hardened open**, reusing `reader.rs::open_artifact`: canonicalize, check the grant on the *canonical* path,
   `O_NOFOLLOW`, regular file only, then confirm the real path of the open descriptor. `..` and symlinks are judged by
   where they land, so a link leading outside the grant gets 403.

Left over: a secret in an ordinary name such as `credentials.json` beside a report is readable. We accept this and
document it.

### Grants

| Document | Granted | If it needs more |
|---|---|---|
| **Inside the worktree or project** | The document's own folder and below | URLs mirror root-relative paths, so `../assets/x.css` resolves, is refused, and the strip shows "3 files blocked · Allow project files". Allowing widens the grant to the root for this open document only; rules 2–5 still apply |
| **Outside** (an artifact row) | The row's file and **its recorded assets**, never the folder | "3 files blocked · Add to artifact" records exactly those paths |

A document at the repo root gets the whole root through its own folder. Rules 2–5 are what protect that case.

**Outside files, without a third gate.** An artifact row covers one file, and `/tmp/report.html` must not open all of
`/tmp`. So gate 1 is extended rather than bypassed:

- New table `artifact_assets(artifactId, path, pathKey)`, owned by `vst-artifacts`. Entries die with their row, don't
  count toward the 500-row `ARTIFACT_CAP`, and don't appear in the Artifacts list. Limit: 1,000 per document.
- Two ways in, both explicit: `vst artifact add report.html --assets <dir>` (the CLI lists the folder; the daemon
  applies rules 2–4 to each file), or the user's click above.
- **Never** collected from the HTML's own references, or the page could grant itself files.
- Reads go through `ArtifactsHandle::open_page_file`, beside `open_video`: scope and row check, asset check, the
  same hardened open, then a descriptor. `read_content` cannot be used: it cuts text at 1 MiB and refuses fonts and
  wasm as binary.
- An asset read is part of the artifact gate in `docs/agent-guide/content-preview.md`: "a scoped artifact row, *or a
  file recorded as that row's asset*". There are still exactly two gates.
- Files generated later need another `--assets` run. The agent prompt says to register assets or write one
  self-contained file.

**URL:** `http://<ui-host>:<port>/<token>/<path>`. The random token sits in the path because cookies are unreliable in
this frame (§9). Relative URLs keep it. Root-absolute ones (`/x.css`) fail, as they do when a report is opened from
disk. It lives in memory while the document is open. Responses carry `Referrer-Policy: same-origin`, so external hosts
don't see it, plus `nosniff` and `no-store`.

**No-auth mode.** With the daemon's auth off (a mode for trusted networks only), a report's scripts can call the daemon API like
anything else on that network. Open only reports you trust in that mode.

## 5. Comments on rendered reports and pages

The browser tab, the phone's Browser panel and a rendered report use one component,
`web-ui/src/components/browser/comments/FrameComments.tsx`: the shared comment kit (`components/comments/surface/`)
around the frame, with one `CommentSurface` (`pageCommentSurface.ts`). It adds no table, route, event, store, pin, box,
list or Send button: threads, create and unfinished text come from `useSurfaceComments` (called for both the `page`
and `text` kinds of one key), and the list's footer is the kit's `CommentSendButton`.

| | Dev page | Rendered report |
|---|---|---|
| Comment key | Address without query and fragment | The report's path |
| Pick an element or draw a box | `page` target | `page` target with `pathKind` |
| Select text (works with Comment off) | — | `text` target, `surface: "html"` |

- A `page` target stores the element (`name`, `role`, `selector`, `id`, `snippet`), `region` as a 0–1 fraction of the
  viewport picture and `size` in its pixels. A drawn box stores the smallest element that holds it.
- Pins follow the element (`locate`); when it is gone there is no pin and the card says so. A drawn box keeps its place
  inside the element only in the window that drew it; elsewhere the pin marks the whole element.
- The picture is the viewport. Without one, the comment is still saved.
- Starting a comment keeps a preview tab. A browser tab with an open box is never unloaded.
- Unadded text is kept in this browser as "Not finished" (the shared `data/unfinished.ts`; its screenshot only until a reload).
- `openedBy` is the agent that ran `vst browser open` for that page or report, when known.
- A report frame that follows a link to another file takes no comments there.
- The daemon stamps a report's `page` target with the file's size and time (`sourceTag`); a changed file makes the
  comment `outdated`. A `text` target on rendered HTML gets its source lines from the daemon.

The page's scripts share a document with ours, so **any message from the frame can be forged**. The parent accepts
only the frame's listener origin, window and current document, matches replies to its own request ids
(`pagePort.ts`), caps every string and number (`pageMessages.ts`), and takes the page's origin from the address it
loaded, never from a message. Comment text is never logged.

Pressing a comment card (composer row, sent card, reply card) opens what it is on: the dev page in a browser tab
(the Browser panel on a phone), or the rendered report, also for text selected on it. The frame then takes the thread
from the hook's `wantedThread` and opens it. Page threads register how to open and name them in
`components/browser/comments/pageSurfaceKind.ts`; report text threads open from the `text` kind
(`components/comments/text/textJump.ts`).

## 6. Localhost apps

The user types a URL, clicks a localhost link in chat, or an agent runs `vst browser open`. Localhost links then open
in the app instead of the system browser: a browser tab on desktop widths, the Browser panel on a phone, whose own
browser can't reach the address (`lib/links/localDevUrl.ts`).

The proxy, one listener per dev-server origin:

- **Targets:** loopback only, trying `127.0.0.1` and `::1`. Refuses the daemon's own port and other listeners.
- **To the server:** sets `Host` and `Origin` to the target (dev servers check them), tunnels WebSockets for hot
  reload, and never forwards the `vst-session` cookie. Browsers send that cookie to every port on a host.
- **To the page:** drops `X-Frame-Options` and `frame-ancestors`, rewrites `Location` to the proxy, and injects the
  script into HTML, adjusting any CSP header only as far as needed (below). Injected responses are `no-store` without
  `ETag`/`Last-Modified`; a response with a `Content-Encoding` other than `identity` passes through unmodified.
- **Cookies:** kept in a jar inside the proxy, per target, in memory, so logins work where the webview blocks
  third-party cookies. Cookies that page scripts read or write themselves are passed through and may not work on
  desktop **[U]**.
- **Access:** no token when the peer and `Host` are loopback and nothing says the request was forwarded, since the
  dev server is equally reachable there. Anything else needs a token, exchanged for a cookie on first load, so network
  access never exposes a loopback dev server (below). Listeners follow `NetworkControl` (`rust/vst-daemon/src/network.rs`) when it is toggled.

### Trust between sites

- A request is foreign when its `Origin` is `null` or names another authority than `Host`, or `Sec-Fetch-Site` is
  `cross-site`/`same-site` without being a navigation. Foreign WebSockets get 403; foreign requests keep their own
  `Origin` and get no jar cookies. `GET`/`HEAD` navigations keep the jar.
- The token-free loopback rule does not apply to forwarded requests (`x-forwarded-*`, `forwarded`,
  `cf-connecting-ip`, `x-real-ip`, `tailscale-*`), nor at all while the port is exposed through Tailscale. The UI must then use
  `bootstrapUrl`.

### CSP on dev pages

Only `frame-ancestors` is removed. The effective script directive is `script-src-elem`, else `script-src`, else
`default-src`:

| Effective directive | Change |
|---|---|
| None | Nothing |
| `'unsafe-inline'` with no nonce, hash or `'strict-dynamic'` | Nothing |
| `script-src-elem` or `script-src` | Add the nonce, drop `'none'` |
| Only `default-src` | Add `script-src` from it (without `'none'`) plus the nonce |

Images from `data:` are also allowed (screenshots): added to `img-src`, or to a new `img-src`
derived from `default-src`. Nothing else is loosened. Each policy of a list and the report-only header get the same
treatment.

## 7. Desktop shell and agent tools

### What lets the frame load

- **Shell CSP.** `csp` and `devCsp` in `tauri.conf.json` allow `frame-src http://127.0.0.1:*` and `localhost`.
- **Served UI CSP.** `spa_csp_for_host` (`rust/vst-daemon/src/server.rs`) adds `frame-src` per request for the validated
  `Host` name with any port. `'self'` is left out: the UI never frames itself.
- **Navigation handler.** wry calls `on_navigation` for subframes too and passes only the URL, so
  `external_nav_handler` allows `http(s)`; embeds inside a page (maps, videos) go through it as well.
- **Token guard.** `build_init_script` sets `window.__VST_TOKEN__` only when the page's origin is the app's own. A
  second line of defence: the script is main-frame only and the sandbox forbids top navigation.
- **Popups and downloads.** `on_new_window` opens the address externally and denies the window; `on_download` saves to
  Downloads.

The frame uses `sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups
allow-popups-to-escape-sandbox allow-downloads"` and no `allow` attribute. Same-origin means the *listener's* origin;
a runtime check refuses a frame URL on the UI's origin. This is the named exception to the HTML-preview rule in
`AGENTS.md`.

### Agent tools

CLI only. It works for every harness and in Terminal mode, and needs no edits to users' MCP config. Default scope is
`$VST_WORKTREE`, else `$VST_PROJECT`. `open` takes an `http://` dev server on this machine or an `.html`/`.htm`
report; `https://` and public sites are refused with a pointer to the http address or a normal browser.

```
vst browser open <localhost-url | file.html>
vst browser reload | back | forward | url
vst browser snapshot [--selector css]                       # page tree with refs (e12)
vst browser screenshot [--ref e12] [--full] [-o path]       # prints a file path
vst browser console [--level error] [--since seq]
vst browser click <ref> | fill <ref> <text> | press <key> | scroll [<ref>] [<dy>]
vst browser wait --text T | --selector S | --url U [--timeout 10s]
vst browser eval '<js>'
```

Commands go daemon → the one WebSocket connection that focused the pane last → `postMessage` → injected script, so one
command runs once. If that connection closes, the command fails with `no_browser_pane`; after a reconnect a window
reports the targets it had focused again, oldest first (closing one of several pages on a target reports nothing).
With no pane open they fail with `no_browser_pane`; an unknown `--target` says so. Clicks and keys are synthetic (`isTrusted=false`). For uploads, real input,
several tabs or headless runs, the skill doc points agents to Claude in Chrome or Playwright.

### Opens

- `BrowserOpen` is `{openId, scopeKind, scopeId, kind: "dev"|"report", url?, path?, targetId?, openedBy?}`; `url`
  for `dev`, `path` for `report` (scope-relative, or absolute for an artifact); `scopeKind` is `worktree` or `project`;
  `openedBy` is the calling agent's session id. The window keeps it per scope and origin (dev) or path (report).
- The daemon stores each open first (the last one per scope and kind, 10 minutes), then broadcasts
  `browser:open`. A window showing that scope calls `POST /api/browser/opens/take`, which returns and removes the
  scope's pending opens; that is the acknowledgement. Nothing is pushed on connect, and reports do not use `file:open`.
- The create call waits up to 2 s for a take of its `openId` (not at all with no WebSocket connection); otherwise the
  response says `queued: true` and the open appears when a window goes to the scope.
- After a take, the create call returns once the page is the current one (a window focused the dev target, or a report
  target of the scope), or after 3 s. A timeout is not `queued`.
- An agent `open` of a report makes no listener and returns no `targetId`: the window makes its own. An `open` of a
  dev URL nothing listens on still opens, with a `warning`.
- A page's own new window (`vst:open`) needs a user gesture (that frame focused, `navigator.userActivation.isActive`)
  or an agent's click or key press still running in it, and all pages together get at most one in 2 s. A gesture adds
  a tab; without one the preview tab is used. A webview without `userActivation` needs only the focused frame, and
  uses the preview tab.

### Owners

| Part | Owner |
|---|---|
| Listeners, proxy, tokens, cookie jar, console buffer, command broker | `rust/vst-browser` (depends on `vst-types` only) |
| File grants, assets table, hardened open | `rust/vst-artifacts`, injected into `vst-browser` as a trait from `vst-daemon/src/server.rs` |
| Routes and wiring | `rust/vst-daemon/src/browser_routes.rs`, `server.rs` |
| Port tunnel, allowed-port and running-list routes | `rust/vst-daemon/src/browser_forward.rs`, `browser_ports.rs` |
| What a port is, the running-port scan | `rust/vst-browser/src/ports.rs`, `running.rs` |
| Allowed ports of each sign-in | `rust/vst-routes/src/auth.rs` |
| Page frame, browser tab and panel, injected script | `web-ui/src/components/browser/` |
| HTML text corpus, line lookup, anchor state | `rust/vst-review` |

The phone panel is the `"browser"` `ToolTab` (`web-ui/src/hooks/useStore.ts`).

The injected script is built from `injected/bridge.ts` (`pnpm run build:bridge`) into the committed
`rust/vst-browser/assets/bridge.js`; CI fails when the two differ.

## 8. External websites

An external URL typed in the bar, or an external link in chat, opens in the system browser through `openExternal`.
Inside a page, a link that would move the frame off our listeners is stopped by `frame-src`; the pane then
offers "Open in system browser" (a blocked redirect may reveal only the site, not the full address **[U]**).

What adding it later would cost:

| Route | Cost | Result |
|---|---|---|
| Plain iframe | Small: widen `frame-src`, add an error state | Only sites that allow framing. No agent tools |
| Send external sites through our proxy | Large and never finished: logins, CSP, absolute URLs | Fragile, and passes users' credentials through the daemon. Don't |
| Native Tauri webview | Large: `unstable` API, bounds sync, overlap with our menus, second tool path | Works with most sites, desktop only. Not worth it now |

Nothing here blocks any of these later.

## 9. Limits compared with a real browser tab

| Area | Desktop shell | Plain browser |
|---|---|---|
| Cookies in the frame | Third-party, so assume blocked **[U]**; hence the path token and the jar | Same site, work |
| `localStorage` | Probably partitioned **[U]**. Lost when the port changes; reuse a target's port when it is free | Same port caveat |
| `alert` / `confirm` | wry has no handler on macOS: expect no dialog and `confirm()` = false **[U]** | Work |
| Popups, `target="_blank"` | Need `on_new_window`; `window.opener` flows never work | Work |
| Downloads | Need `on_download` | Work |
| Camera, microphone, location, clipboard | Off: no `allow` attribute. This matters because wry grants media requests without asking; confirm the frame is refused **[U]** | Off |
| File upload | wry opens a file panel; expected to work in a frame **[U]** | Works |
| Secure-context APIs (service workers, `crypto.subtle`) | May be missing under a `tauri://` parent **[U]** | Work on localhost, not over plain-HTTP LAN |
| Redirect out (OAuth) | Blocked, "Open in system browser". The login finishes there, not in the frame | Same |
| Screenshots | Redrawn from the DOM: WebGL, video and cross-origin frames may be blank | Same |

**Remote viewers**

- **LAN, or tailnet by IP:** works when network access is on.
- **`https://*.ts.net`:** an HTTP listener is mixed content, so each one needs its own `tailscale serve` HTTPS port.
  `disable_serve` runs `serve reset`, which clears those too.
- **Cloudflare tunnel:** one hostname, one port. Not supported: reports use the fallback, the Browser tab says why.
- **Apps with a hard-coded `http://localhost:8080` API:** they call the *viewer's* machine and fail.

These limits are those of the web UI, whose frames need a port of their own. A client of the port tunnel (§10) needs
only the daemon's port, so a Cloudflare or Tailscale address works for it (not yet tried over real links). Its pages
load as `localhost`, so a hard-coded API works once that port is allowed too.

## 10. Port tunnel

For the native phone app. The app listens on the phone's own loopback, and each connection its web view makes becomes
one WebSocket to the daemon, which connects to the same port on this machine and copies bytes both ways. Nothing is
parsed or rewritten. Routes, frames, limits and close codes:
[API contract](API-CONTRACT.md#ports-and-the-port-tunnel). The web UI does not use it.

Port rules, all checked in the daemon, for every tunnel:

1. Loopback ports of this machine only. A request cannot name a host.
2. Refused by number: the daemon's port, `VST_TUNNEL_PORT`, the port of an enabled Cloudflare tunnel, and every
   browser listener except a live report listener.
3. Refused by answer: a server whose `GET /health` is a vibe-station daemon's (1 s, 4 KiB, no redirects; a yes is kept
   30 s, a no 2 s), asked on the address the tunnel connected to. A server of yours that itself passes requests on to
   the daemon (a dev server's proxy) is not recognised; the daemon still asks for a token there.
4. Otherwise the sign-in must have allowed the port (`PUT /api/browser/ports/:port`). The list is in its session record, so a
   [saved login](AUTH.md#session-model) keeps it across a restart.

- A live **report** listener needs no permission. The daemon made it to show one report, it serves only that report's granted
  files (§4), and the address holds a random token. An open tunnel keeps the report from being swept.
- The permission stops a page from quietly reaching a second port. It does not protect the machine from the phone, which can
  already type into terminals there. It is for the port, not for the program now on it.
- Revoking a sign-in, its expiry and network access off close its tunnels; so does taking the port back.
- Logged: port, close code, byte counts. Never addresses, headers or bytes.
- The "running now" list reads the environment of listening processes and their parents to find `VST_SESSION`. Only
  that value is kept; nothing else of an environment or command line is stored, logged or returned.

## 11. Rules as built

### Injected page contract

Every HTML page gets, first inside `<head>` (after `<html>` or the doctype when there is no head, never before the
doctype): one inline script with the globals, `<meta name="vst-doc-id">`, then `<script data-vst-bridge>`.

| Global | Value |
|---|---|
| `__VST_DOC_ID__` | A new UUID for each HTML response, on dev and report listeners, the report's own document included. Same-document navigation keeps it |
| `__VST_PARENT_ORIGINS__` | Exact origins the bridge obeys: the Tauri app origins, the daemon's own, and each creator's `Origin` that passed `origin_policy` |
| `__VST_TARGET_ORIGIN__` | The dev server's origin; `null` for reports |

Only documents get the bridge: a request whose `Sec-Fetch-Dest` is present and is not `document`, `iframe` or
`frame` (a `fetch`/XHR fragment) passes through unchanged. The bridge also refuses to start twice. Injected dev
responses are never cached (§6), so a cached page never returns under an old id.

| Direction | Message | Fields and meaning |
|---|---|---|
| Page → parent | `vst:boot` | `docId, pathname, path, kind: push\|replace\|pop\|reload` (how the page was reached; missing means `push`), as soon as the bridge runs |
| | `vst:ready` | Same fields, on DOMContentLoaded |
| | `vst:nav` | Same fields plus `kind: push\|replace\|pop`, on same-document navigation |
| | `vst:alive` | `docId`: the answer to `vst:ping`, also before DOM ready |
| | `vst:focus` | `docId`, on window `focus` and `pointerdown`. A hint: acted on only if that iframe is `document.activeElement` |
| | `vst:selection` | `quote, prefix, suffix, occurrence, rect`; `visible: false` when scrolled out of view. Read for reports |
| | `vst:page-result` | `requestId, ok, data`: the answer to `vst:page` |
| | `vst:changed` | Scrolled, resized or changed (at most 10 per second), only after a first `vst:page`. The parent takes at most one per animation frame |
| | `vst:comment-key` | ⇧⌘C / Ctrl+Shift+C pressed inside the page. Acted on only if that iframe is `document.activeElement` |
| | `vst:open` | `url`: a new window on this machine. Gated, see Opens |
| | `vst:cmd-result` | Images as `pngBase64`, never a file path |
| Parent → page | `vst:cmd` | No scope ids |
| | `vst:page` | `requestId, op`: `hit`, `step`, `locate`, `crop`, `scrollBy`, `reveal` (`injected/pageProtocol.ts`) |
| | `vst:history` | `dir: back\|forward` |
| | `vst:ping` | `docId`: is this document still there? |

`path` (pathname, query, hash; at most 4096 characters) is only for the address bar, history and reload. The parent
runs the `url`, `reload`, `back` and `forward` commands itself.

### Targets and listeners

- A dev target is unique per scope and dev origin: the same id, port, token and cookie jar come back, with the
  requested path, query and fragment. A report target is new each time.
- A sweep runs every 60 s and removes any target with no request, pane focus or keepalive for 20 minutes and no open
  WebSocket. The UI deletes report targets on unmount and never dev targets. A recreated dev target gets its old port
  when free.
- Removing a target closes its open connections, so a reused port never answers with an old token. Turning network
  access off closes non-loopback connections.
- `GET /api/browser/targets/:id` returns `blockedAssets` and `blockedOutside` (distinct files for the page now
  showing) and, for reports, `contentStamp`, which changes when a file the page used changes.

## 12. The browser tab

Not done: the agent is not told its page is behind another tab, and two tabs on one address share one
target (only the most recently focused one answers commands).

Known limits:

- Leaving a workspace unloads its pages.
- A rendered report keeps its frame through a tab switch and a tab move, like a page. Both still reload or unload it
  when: it is not showing a live frame (Source view, still loading, unreachable); it is one of the older ones past the
  limit of 5 it shares with browser pages (never with a comment box open); or its preview tab was replaced. A file edit
  reloads it, also behind another tab. Previews outside the splits (tools pane, phones) still unload on a switch.
- A tab restored in another window starts without the address's query and fragment.
- This machine's own network address is loaded over loopback, so a server bound only to that address is not
  reachable this way. IPv4 only.

### 12.1 The browser is a tab

On desktop a browser page is a tab in the split view, like a file: drag it, split with it, make it full screen, close
it. There is no desktop Browser panel in the tools pane.

```
┌ agent tabs ──────┬ report.html │ localhost:5199 ×│ + ┬ Files ──┬───┐
│                  │ ← → ⟳  [ http://localhost:5199/ ] ⌖ │       │ 🌐│ ◀ press: new browser tab
│  chat            │            your app                 │       │   │
└──────────────────┴─────────────────────────────────────┴───────┴───┘
```

| Action | Result |
|---|---|
| Press the rail globe | A new, blank browser tab with the address bar focused. A blank one already in that split is focused instead |
| Tap a localhost link | A tab already on that URL is focused, without reload. Otherwise the preview browser tab navigates to it (Back returns); with none, a new preview tab |
| ⌘/Ctrl + tap | A new tab that stays |
| "Keep open", or typing a URL in the bar | Links no longer reuse the tab |
| Link to this machine's own LAN or Tailscale address | Same as localhost. The daemon confirms the address is its own and loads it over loopback |
| A localhost link on a phone | The Browser panel in the tools pane |
| Other addresses (on a phone, also this machine's LAN or Tailscale address) | System (or phone) browser |
| `vst browser open` | Navigates the preview browser tab (never one you kept), else makes one in a split other than the chat's. Keyboard focus and the focused split do not change. With no room to split it opens behind the current tab and the agent is told it is not visible |
| Other `vst browser` commands | Go to one tab only: the last focused browser tab |

- **Files and pages never replace each other.** A preview browser tab is only replaced by browser navigation, and a
  preview file tab only by another file.
- **Phones** have no split view, so they keep the Browser panel in the tools pane (same page view inside).
- A Vibe has no checkout, so it has no globe.
- **Saved with the layout:** the tab's checkout and address (without query or fragment, which can hold secrets). Another
  window or device uses that address only when it first loads the tab, so two windows never steer each other.
  Back/Forward history is per tab, per window, and is lost on restart.
- **Two tabs on one address** share one target: a command carries the target id, not a tab id, and only the most
  recently focused of them answers.

**How it stays loaded.** A split draws only its active tab, and moving a frame in the page reloads it. So each
browser tab (address bar, notices and page together) lives in one fixed layer, positioned over an empty
placeholder in its split:

- hidden when its tab is not active; at most 5 stay loaded (pages and rendered reports together), and the oldest
  reloads when you return to it;
- clicking it focuses its split;
- it ignores the pointer while a splitter or tab is being dragged, and the drop hint draws above it;
- it sits under menus and popovers, and above other splits only when its split is full screen;
- it follows every layout change, including moves that keep the same size.

Around the splits:

- **Browser** — on desktop a page is a tab in the splits (§12.1). Phones keep the Browser panel in the tools pane,
  keyed by the checkout. Vibes have no globe.
- **Reports** — on desktop an HTML report is a file tab in a split, not a preview inside the tools pane. The layer of
  §12.1 draws the whole tab, so its frame survives a tab switch and move.
- **Pending opens** — `PendingFileOpens` (`App.tsx`) drains `vst file open` only once the context's splits are on
  screen. `vst browser open` follows the same rule through `opens/take` (§7); until then it stays on the daemon.
- **Framed pages in splits** — a click inside a frame focuses its split (window `blur`), and frames ignore the pointer
  while a sash or a tab is dragged.

### 12.2 Direction: the rail button may go (not part of this build)

Later, a localhost app may be registered as an artifact, and tapping it opens a browser tab. The globe could then be
removed. So the tab takes only a checkout and an address, and any caller can open one; nothing depends on the globe.
The globe opens an empty tab directly. Artifacts are file paths today, so URL artifacts would be new work.
