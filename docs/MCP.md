# MCP server

Drive agents from Claude or Gemini. Off by default; turned on in **Settings → Remote Access → MCP**, separate from phone access.

## Processes

| Process | Role | Holds |
|---|---|---|
| Daemon (`rust/vst-daemon/src/mcp/`) | OAuth state, access levels, tools, supervision | Clients, grants, hashed tokens |
| `vst mcp-serve` (`rust/vst-mcp`) | The only public surface: `127.0.0.1:7621` | Nothing; asks the daemon about every request |
| `vst-tsnet` (`tsnet-helper/`) or `cloudflared` | Public address in front of 7621 | Its own state under `<vst home>/mcp/` |

- `vst-mcp` depends on `vst-types` only; never on the store, routes or agents.
- Children are stopped with the daemon (also before an update's `exec` restart) and recreated at boot. A recorded PID is signalled only if it still carries this install's marker argument.

## Public routes (everything else is 404)

`/mcp` (POST, Bearer) · `/register` · `/authorize`, `/authorize/code`, `/authorize.js`, `/authorize.css` · `/token` · `/.well-known/oauth-protected-resource[/mcp]` · `/.well-known/oauth-authorization-server`

- Headers must arrive within 30 s (also the idle keep-alive limit).
- Registration, authorize, code, token and failed auth are rate limited; a valid token never is.

## Sign-in

- OAuth 2.1 with dynamic client registration and PKCE S256. No third-party login.
- In vibe-station, **Connect an app** on the MCP card picks a level and shows a one-time code (`XXXX-XXXX`, 10 minutes, single use, one at a time). The user pastes it on the app's sign-in page; case, spaces and dashes don't matter. Nothing else lets an app in. The page shows the host the access goes to ("an app on this computer" for loopback) and only our own origin may post the code.
- The sign-in page waits 10 minutes. At most 100 wait; the oldest makes way. Turning MCP off drops them and the code.
- Creating or cancelling a code needs vibe-station on this computer (desktop or local browser): the CLI token, agent calls, phones and remote browsers get 403.
- Level change and Remove need a signed-in person: desktop, browser or paired phone. The CLI token and agent calls get 403.
- Access token 1 h, refresh token rotated on use. Remove works on the next request. Unused for 30 days expires.

## Access levels

| Level | Can |
|---|---|
| Read only | List projects, Vibes, worktrees, agents, modes; read replies |
| Control, agents ask | Also create, start, message and resume agents, only ones that ask before acting. Stop any agent it can reach (all but plain-PTY ones), whether it asks or not |
| Full control | Also Auto-approve agents, `!` `/` `$` commands, any Terminal agent |

Under **Control, agents ask** a message is refused when the agent:

- runs on Auto-approve (its own level, or the one from its worktree, Vibe or the default), or is set to Ask but was launched without it
- only asks for some actions (agy Rich Chat)
- has remembered approvals and this app did not start it
- runs in a Terminal whose pane can't be proven ready for input (only Claude can today). Such an agent can still be started and read

Tools: `list_projects`, `list_vibes`, `list_worktrees`, `list_agents`, `list_modes`, `create_worktree`, `start_agent`, `send_message`, `read_replies`, `stop_agent`, `resume_agent`. The gate is `rust/vst-routes/src/sessions/mcp_gate.rs`.

- `start_agent` takes one of `projectId`, `worktreeId`, `vibeId`; `create_worktree` takes `projectId`.
- Both take `modeId` or `harness` (a CLI without a mode). A Vibe has defaults, so there both are optional.
- An identical write call within 2 minutes returns the first result, so a retry makes nothing twice. A different `name` (or `branch`) starts another agent.
- Not available: creating or editing Vibes, Spaces, starting in a subfolder, choosing a model (use a mode). `list_agents` shows the subfolder of an agent that has one.

## Address options

| Option | Needs | Address |
|---|---|---|
| Tailscale (default) | Funnel allowed on your tailnet; one sign-in | Permanent `*.ts.net`, a separate device; your Tailscale app and `tailscale serve` are untouched |
| Cloudflare, own domain | Named tunnel hostname and token | Permanent |
| Cloudflare quick tunnel | `cloudflared` | New on every start, including the automatic restart after it stops |
| Custom address | Your own proxy to `127.0.0.1:7621` | Yours |
| This computer only | Nothing | `http://127.0.0.1:7621/mcp` |

- A daemon with sign-in off (`VST_NO_AUTH`) allows only **This computer only**.
- A stopped tunnel or helper is restarted by itself, with waits growing to a minute; a quick tunnel shows as offline after three failed starts and keeps trying. The rules are in `rust/vst-daemon/src/mcp/runner.rs`.
- The port never changes by itself; if it is taken the card offers another. From another port, the off and port-taken states offer 7621 again.
- The Tailscale device name is saved the first time it is used, so renaming the computer doesn't move the address.
- `VST_TSNET_BIN` overrides the helper path (default: beside the daemon binary). Build it with `scripts/build-tsnet.sh`.

## Limits

See [Security](SECURITY.md#mcp-server).
