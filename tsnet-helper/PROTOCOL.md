# `vst-tsnet` protocol

The daemon runs the helper and talks to it over stdio. `testdata/events.jsonl` holds one line per
event and is read by both the Go and the Rust tests.

## Command line

- `vst-tsnet --state-dir <dir>`: run. `<dir>` (`<vst_home>/mcp/tsnet`) is the helper's own state.
- `vst-tsnet --version`: print the version and exit.
- Binary lookup in the daemon: `VST_TSNET_BIN`, else beside the daemon executable.

## Streams

- One JSON object per line. stdin = commands, stdout = events, stderr = errors only.
- EOF on stdin means `stop`.

## Commands (stdin)

```jsonc
{"cmd":"start","hostname":"studio-mac-mcp","target":"127.0.0.1:7621"}
{"cmd":"login"}   // new sign-in URL (first time or signed out)
{"cmd":"stop"}
```

## Events (stdout)

```jsonc
{"type":"state","state":"starting"}
{"type":"needs_login","url":"https://login.tailscale.com/a/…","expired":false}
{"type":"running","dnsName":"studio-mac-mcp.tail4c2e.ts.net"}
{"type":"error","code":"funnel_not_allowed|https_not_enabled|needs_machine_auth|listen_failed|internal",
 "message":"…","adminUrl":"https://login.tailscale.com/admin/…"}   // adminUrl is optional
```

- `needs_login` after an earlier `running` sets `expired: true`.

## Behaviour

- `tsnet.Server{Dir, Hostname, Ephemeral:false}`; `Logf` and `UserLogf` discard; unset `TS_AUTHKEY`;
  set `TS_NO_LOGS_NO_SUPPORT=true`.
- On `Running`: `ipn.CheckFunnelAccess(443, self)`, then `ListenFunnel("tcp", ":443")` without
  `FunnelOnly`; re-check errors every 30 s.
- Reverse proxy to the loopback `target` only; keep `Host`; delete inbound `X-Forwarded-*` and
  `x-vst-client-ip`.
- Real client address: `ConnContext` → `tls.Conn.NetConn()` → `ipn.FunnelConn.Src` (else
  `RemoteAddr`); set `x-vst-client-ip`.
- Never run the `tailscale` CLI or touch another state dir.
