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
| Agent uses `vst agent create/send` normally | Spawn is clamped to the caller's level, Ask to Auto sends are refused, agents cannot answer cards or loosen levels |
| Agent calls the API directly without the header (for example `curl`) | Treated as a human: no clamp, no Ask-to-Auto block, can answer its own cards and loosen its own level |
| Prompt-injected or hostile agent | Not stopped. It only needs one allowed command to reach the API |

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
