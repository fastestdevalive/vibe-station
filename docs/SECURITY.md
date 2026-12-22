# Security: agent trust and caller identity

What vibe-station does and does not protect against when several agents share one daemon. For how Ask and Auto-approve work, see [Agent permissions](AGENT-PERMISSIONS.md).

## Threat model today

| Statement | Detail |
|---|---|
| Ask is a guardrail, not a sandbox | An agent that is allowed to run commands can do anything the user can |
| The boundary is the OS user | Any process running as the same user can reach the daemon API and read the files an agent can read |
| Agent callers are identified by a header they send | The `vst` CLI sends `x-vst-session` from `VST_SESSION`. The daemon trusts it. A request without it is treated as a human |

## What the header check does and does not stop

| Case | Result |
|---|---|
| Agent uses `vst agent create/send` normally | Spawn is clamped to the caller's level (including Vibe chats via `vibe:<vibeId>`), Ask to Auto sends are refused, agents cannot answer cards or loosen levels |
| Agent calls the API directly without the header (for example `curl`) | Treated as a human: no clamp, no Ask-to-Auto block, can answer its own cards and loosen its own level |
| Prompt-injected or hostile agent | Not stopped. It only needs one allowed command to reach the API |

## Machine and device identity

| Statement | Detail |
|---|---|
| Client identity is a claim | `X-VST-Client`, `?client=` and `User-Agent` only label a device; never used for auth; never logged, except `User-Agent` in the debug line for a pairing request |
| `machineId` is public | It is on unauthenticated `/health` and is not proof of identity: a match may group addresses but must not alone send a token to a new one |
| Names stay private | A machine name often holds a person's name: it is not on `/health`, only behind auth and in the pairing QR shown to the owner |
| Renames are deliberate | The phone's "Name this machine" Save stays local; `PATCH /api/machine` renames for every client and is for an explicit rename only |

Formats: [Authentication](AUTH.md#client-identity).

## Device control is a guardrail

- "One driver per device", take-over and "agents may stop only devices they started" (`docs/DEVICES.md`) stop agents and the user tripping over each other. They are **not** a security boundary.
- An agent with a shell can call `adb`, `xcrun simctl` or `idb` directly, or send requests without `x-vst-session` and be treated as the user. The skill tells agents to use `vst device`; nothing enforces it.

## MCP server

An app you connect can drive agents from outside this computer. See [MCP server](MCP.md) for levels and routes.

| Statement | Detail |
|---|---|
| "Agents ask" is not a sandbox | Agents on Ask read files without asking, so an app can have an agent read anything you can and report it back |
| Daemon tokens are redacted from tool results | A safety net only: it does not catch an encoded or split token, or other secrets |
| A local agent could approve an app | Approval refuses the CLI token and agent calls, but a process running as you can read the desktop token in `config.json` (or drop the header, above) and approve |
| The CLI and desktop tokens only work on this computer | Refused through a tunnel, a proxy or the network, so a leaked copy is useless elsewhere. See [AUTH](AUTH.md) |
| The public process is not trusted | The daemon owns OAuth state and checks every call. A compromised `mcp-serve` can still reuse tokens it sees, within their levels |

## TODO: derive the caller from the process, not the header

Status: not started. Separate effort, not part of agent permissions.

| Step | Detail |
|---|---|
| 1. Identify the connecting process | Read the peer pid and uid of each local connection (macOS and Linux socket APIs) |
| 2. Walk its parents | If any ancestor is an agent's session process, the caller is that agent. The header becomes a hint only |
| 3. Roll out log-only first | Record every case where the process-derived caller and the header disagree. Enforce only after the log is clean |
| 4. Handle detached processes | An agent's daemonized child is re-parented to init/launchd and would look like a human. Track process groups or sessions |
| 5. Keep the UI and a human's terminal working | A browser or a terminal with no agent ancestor stays a human |
| 6. Then enforce the delegation cap | A spawned or messaged agent's level can never exceed the caller's, using the process-derived caller |

Prior art (read-only research of eight competitors, Dec 2026): supermux derives the caller from the kernel peer pid and process ancestry, nodeterm and monocode use per-agent tokens, none of the eight caps delegation.
