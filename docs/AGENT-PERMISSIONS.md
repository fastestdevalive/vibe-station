# Agent permissions

[Agent / Coding Guidelines](../AGENTS.md)

How each agent harness handles **Ask** (the agent asks before it acts) versus **Auto-approve** (it just acts).

Current per-harness support matrix: [AGENT-PERMISSIONS-STATUS.md](AGENT-PERMISSIONS-STATUS.md).

> **Status (Dec 2026): Claude (Rich Chat + Terminal), Codex (Rich Chat + Terminal), OpenCode (Rich Chat + Terminal), Grok (Rich Chat + Terminal), omp (Terminal; Rich Chat on omp 19.7.0+), pi (Terminal), and agy (Terminal; Rich Chat with a caveat: shell commands only) support Ask; other harnesses and cells are planned.**
> "Today" columns describe the code as it is. "Planned" columns describe the agreed design; where a cell has shipped, it repeats the Today behaviour.
> Update this file in the same commit that changes any cell.

## The matrix

| Harness | Rich Chat? | Today: Terminal | Today: Rich Chat | Planned Ask: Terminal | Planned Ask: Rich Chat | How the level is set in Rich Chat | Ask/auto advertised as an ACP mode? |
|---|---|---|---|---|---|---|---|
| **Claude** | Yes (default) | `--permission-mode default` in Ask; `--dangerously-skip-permissions` in Auto | Approval card in Ask; `allow_once` in Auto (`allow_always` for `switch_mode` or fallback) | `--permission-mode default` | Approval card | ACP `session/set_config_option` `mode`. Ask is `default` or `plan` | Yes (`default`, `plan`, `auto`, `acceptEdits`, ...) per adapter source |
| **Codex** | Yes (default) | `-a on-request -s read-only` in Ask (with TUI prompt detector); `--dangerously-bypass-approvals-and-sandbox` in Auto | Approval card in Ask (`mode=read-only`); `mode=agent-full-access` in Auto | `-a on-request -s read-only` | Approval card (`mode=read-only`: gates `apply_patch` edits and escalated shell commands) | ACP `session/set_config_option` `mode` (updates approval policy and sandbox live without respawn) | Yes (`read-only`, `workspace-write`, `agent`, `agent-full-access`), coupled to the sandbox |
| **OpenCode** | Yes (default) | injected `OPENCODE_CONFIG` carrying `permission: ask` in Ask (with the TUI prompt detector for the `△ Permission required` dialog) and `permission: allow` in Auto; Terminal Ask also sets `OPENCODE_CONFIG_CONTENT`; Ask also launches with `--standalone` | Approval card in Ask; `permission: allow` in Auto | Injected config `permission: ask`; Terminal also sets `OPENCODE_CONFIG_CONTENT` (a project `opencode.json` outranks the file); **Terminal Ask is offered only when the probed OpenCode takes `--standalone` (v2)**, because only then does the TUI honour that per-process config. v1 or an unreadable probe → Unsupported with an "update OpenCode" reason | Approval card | Injected config + `OPENCODE_CONFIG_CONTENT`, process restart | **No.** Modes are `build`, `plan` |
| **omp** | Yes (default) | `--approval-mode always-ask` in Ask (with TUI prompt detector); `--approval-mode yolo` in Auto | Approval card in Ask **only on `omp` ≥19.7.0** (detected once per process from `omp --version` on the launch PATH; older or unreadable → Unsupported with an "update omp" reason; takes effect after a restart): `acp-tool-approvals.ts` routes `write`/in-place `edit` through `session/request_permission` (18.20.0 and 19.6.1 only forwarded `bash`, silently denying `write`/`edit`, and `-e` extensions can't trigger a request); `--approval-mode yolo` in Auto | `--approval-mode always-ask` plus `--config <vst_home>/omp/ask-policy.yml` (sets `bash`/`write`/`edit`/`eval`/`ast_edit`/`task`/`browser`/`computer` back to `prompt`: omp honours a per-tool `tools.approval: {bash: allow}` from the user's config or the repo's `.omp/config.yml` in every mode, which would otherwise silently turn Ask off; MCP/custom tools have no wildcard and keep their own policy) | Approval card on `omp` ≥19.7.0; the `write` card has no title/path (shown as "Permission request") | Launch flag, process restart | **No.** Modes are `default`, `plan` |
| **Grok** | Yes (default) | `--permission-mode default` in Ask (with TUI prompt detector); `--always-approve` in Auto | Approval card in Ask (`grok --permission-mode default agent --no-leader stdio`); `--always-approve` in Auto | `--permission-mode default` | Approval card | Launch flag, process restart | **No.** No modes at all |
| **Cursor** | Yes (default) | `--force --sandbox disabled --approve-mcps` | `cursor-agent acp` (no flags), we auto-answer | **Unsupported.** Dropping `--force` asks for shell only (TUI detector + fixtures exist) | **Unsupported.** `cursor-agent acp --trust` sends `session/request_permission` for shell only | n/a | **No.** ACP modes are `agent`, `plan`, `ask` (read-only, not an Ask level) |
| **agy** | Yes (Terminal is default) | `--settings '{"agentMode":"","toolPermission":"strict"}'` in Ask (with TUI prompt detector); `--dangerously-skip-permissions` in Auto | **Supported with a caveat**: `agy --settings '{"agentMode":"","toolPermission":"strict"}' acp` in Ask (shell commands ask; workspace file writes/edits never ask; saved allow rules still apply); `agy acp --dangerously-skip-permissions` in Auto | `--settings '{"agentMode":"","toolPermission":"strict"}'` | Not applicable: Ask is Supported (the caveat is shown wherever Ask is chosen) | Launch flag, process restart (`default` mode does not beat `--dangerously-skip-permissions`, so no live switch) | Yes on `agy acp` (`default`, `accept-edits`, `auto`, `plan`), but `auto` is not skip-permissions and we do not use it |
| **pi** | No | Shipped `-e <vst_home>/pi/vst-ask.js` extension in Ask (with TUI prompt detector); `--approve` (no-op in 0.73.1) in Auto | n/a (feasible via a new ACP adapter crate over `pi --mode rpc` + `extension_ui_request`) | Shipped `-e` extension | Optional future ACP adapter over `pi --mode rpc` | n/a | n/a |

## How sure we are

| Harness | Checked how | Still to verify before shipping Ask |
|---|---|---|
| Claude | Read our plugin and the shipped Rust ACP adapter source. A resumed session comes back in its transcript's last mode, so Ask is re-applied on every load | Live prompt; that setting `mode` sticks after a resume; that Claude reports mode changes it makes itself |
| Codex | Verified live on `codex` 0.178.0 + `codex-acp` 0.2.0+upstream.2.2.2 (Rich Chat + Terminal): `mode=read-only` / `-a on-request -s read-only` gates `apply_patch` edits and escalated shell commands (`agent` is Auto review and does not ask); live `read-only` ↔ `agent-full-access` switching updates both approval policy and sandbox on a running connection; overrides permissive `CODEX_CONFIG`/`.codex/config.toml`; captured TUI fixtures | Sandbox behavior in containers (bwrap can fail) |
| OpenCode | Probed `opencode acp` 2.1.2 (`initialize` + `session/new` + live Ask/Deny; `OPENCODE_CONFIG_CONTENT` overrides project `opencode.json`); Terminal TUI 2.1.2 live (shell/write/edit ask, Reject blocks, Allow runs) | Live checklist items 3, 4, 6, 7 |
| omp | Verified with real `omp` (local mock OpenAI provider; the host's `deepseek-local` is unreachable, which is why `omp -p` against the real config hangs). **Terminal** 18.20.0: `always-ask` prompts for `bash`, `write` and `edit`, overrides `tools.approvalMode: yolo`; TUI fixtures captured (also 19.7.0, same approval box). **Rich Chat** (`omp acp`, a probe ACP client with vst's capabilities): 18.20.0 and 19.6.1 raise no request for `write`/`edit` and deny them; 19.7.0, 19.7.1, 19.8.0, 19.8.2 ask before `bash`, `write` and `edit`, Deny blocks and the turn continues, Allow runs. A per-tool `allow` in user config or the repo's `.omp/config.yml` switched Ask off on both versions; the per-launch `--config` overlay restores it (verified with both configs permissive). Auto (`yolo`) unchanged. Streaming, cancel, `session/load` resume (needs the `vst-links` symlink the plugin makes), history replay and `omp models --json` showed no defects | Not run through the full daemon + UI; smoke-test with a real provider |
| Grok | Verified live on `grok` 1.0.112 (Rich Chat + Terminal): `echo … > …`, `write`, and `edit` prompt (bare `touch`/`mkdir` are built-in read-only shell commands in Grok). Deny blocks & continues; Allow runs; `--permission-mode default` overrides permissive `GROK_CONFIG`/`GROK_CONFIG_PATH` and holds across `session/load` and `-r` resume; captured TUI fixtures | Per-tool allow rules in user/project config behave like Claude's `permissions.allow` |
| Cursor | Probed live on `cursor-agent` 2026.12.15 (signed in; temp dirs, own tmux socket). TUI without `--force`: a shell command shows `Run this command?` (Run once / Add to allowlist / Run Everything / Skip), Skip blocks and the model continues. `cursor-agent acp --trust`: `session/request_permission` (`allow_once`/`allow_always`/`reject_once`) before shell, Reject blocks and the turn ends normally. **File edits are never gated** on either channel: the `Write` tool ran with no prompt (also right after a denied shell command). A permissive project `.cursor/cli.json` (`permissions.allow: ["Shell(touch)"]`) runs shell with no prompt. A `--plugin-dir` hook (`beforeShellExecution` → `{"permission":"ask"}`) forces the prompt even then (`Hook requested approval`), but a `preToolUse` hook's `ask` for `Write`/`Edit` is ignored (only `deny` is enforced); `--auto-review` auto-ran both. A new workspace also needs trust first (`acp` fails `Workspace Trust Required` without `--trust`/`--force`; the TUI shows a trust box) | Upstream: an approval prompt for file edits (or `ask` honoured on `preToolUse`). Then: drop `--force`, add a per-launch `--plugin-dir` shell-ask hook, set `version_floor` |
| agy | Verified live. Terminal (1.6.0): `--settings '{"agentMode":"","toolPermission":"strict"}'` overrides agy 1.6+'s Auto default and permissive `.gemini/settings.json`, gates `run_command`, `write_file`, and `edit_file`, holds across `-i` and `--conversation` resume, and has captured TUI fixtures. Rich Chat (native `agy acp` 1.6.1): `default` mode sends `session/request_permission` (`allow_once`/`reject_once`) before `run_command` (Deny leaves no file and the turn ends normally; Allow runs), but `write_file` and `edit_file` inside the workspace run with no request, and `acp` rejects `--settings` (`flags provided but not defined`); `--gemini-dir` to a temp config loses the sign-in. Saved `permissions` rules are honoured by `agy acp` (1.5.30+). Re-verified Dec 19 on 1.6.1 with the top-level `agy --settings '{"agentMode":"","toolPermission":"strict"}' acp` (accepted): shell asks, Allow runs, Deny leaves no file; writes still do not ask. In `default` mode WITH `--dangerously-skip-permissions` nothing asks, and `auto` mode without the flag also never asked (benign shell, `rm -rf`, write outside the workspace), so Auto keeps the flag and Ask/Auto switch by respawn. Product decision: Rich Chat Ask is `Supported` and the user is told the caveat when choosing Ask and when creating a mode | Upstream: gate file writes on `agy acp` |
| pi | Verified real `pi` 0.73.1 in isolated tmux with a local mock OpenAI provider (`pi` had no configured provider on host): `--approve` is an unknown/no-op flag; shipped zero-import `-e <vst_home>/pi/vst-ask.js` gates `bash`, `write`, `edit` and custom tools, survives `/reload` and permissive user extensions/settings, and has captured TUI fixtures. Also verified `pi --mode rpc -e vst-ask.js` live: emits `extension_ui_request` before tool execution and blocks on Deny | Live run against a real provider; decision on building a `vst-pi-rpc-acp` adapter crate |

## Two separate problems

| | Setting the level (Ask or Auto) | Asking and answering |
|---|---|---|
| Standard in ACP? | **No.** Each harness does it its own way | **Yes.** `session/request_permission` |
| Who starts it | vibe-station | The agent calls us |
| Where the code belongs | In each `AgentPlugin` | Once, shared by every ACP harness |
| Applies to Terminal? | Yes, as launch flags | No. The harness's own TUI asks; we never send keys |

`plan` is **not** a substitute for Ask. Never map Ask onto whichever advertised mode looks closest. A Claude agent on Ask may be *in* plan mode, and we leave it there; leaving the plan is itself a request that shows a card.

## Where the setting comes from

| Level | Values | Notes |
|---|---|---|
| Global default | Ask, Auto-approve | Ships as **Auto-approve**. Existing users see no change on upgrade |
| Worktree / Vibe | Use default, Ask, Auto-approve | Direct (no-worktree, no-Vibe) agents skip this level |
| Agent | Use worktree/Vibe setting, Ask, Auto-approve | Nearest explicit value wins, resolved live |
| Agent spawned by an agent | The stricter of the parent's value and its own | An agent cannot spawn its way out of Ask. A human can loosen it afterwards |

Stored in daemon data only. A file committed to a repo can never loosen permissions.

## What we answer on `session/request_permission`

One rule: **a card is shown if the agent is on Ask now and the kind is not remembered.**

| What happens | Response | Remembered? |
|---|---|---|
| User clicks **Deny** | `reject_once` | No |
| User clicks **Allow once** | `allow_once` | No |
| User clicks **Allow \<kind\> for this agent** | `allow_once` | The kind, for this agent, on our side |
| Later request of a remembered kind | `allow_once`, no card | - |
| Agent is on Auto-approve but asks anyway | `allow_once`, no card. If the harness offers only `allow_always`, we send that | No |
| Agent is on Auto-approve and asks to leave plan mode (`switch_mode`) | Today's choice (`allow_always` first), so Claude keeps going in auto mode | No |
| User hits Stop while the card is up | `cancelled` | No |
| Nobody answers | Nothing. It waits; there is no auto-deny | - |

On Ask we never send `allow_always`: Claude persists it as a permanent rule in `.claude/settings.local.json`. That is also why Auto-approve prefers `allow_once` whenever it is offered. We never send `reject_always`.

## Kinds of request

The harness tags each request with an ACP tool kind. We do not classify anything ourselves.

| Kind | Example | "Allow for this agent" offered? |
|---|---|---|
| `execute` | `npm test`, `git push` | Yes. Covers **all** commands, not just the one shown |
| `edit` | Change `src/app.ts` | Yes |
| `delete` | Remove a file | Yes. `rm` run through bash arrives as `execute` |
| `move` | Rename a file | Yes |
| `read` | Open a file | Yes (harnesses rarely ask) |
| `search` | Grep the repo | Yes (harnesses rarely ask) |
| `fetch` | Load a URL | Yes |
| `think` | Planning | Yes (harnesses rarely ask) |
| `switch_mode` | Leave plan mode, start implementing | **No.** Allow once or Deny only |
| `other`, or no kind | Often MCP tools | **No.** Allow once or Deny only |

## What carries over

| You do | Ask / Auto-approve setting | Allowed kinds |
|---|---|---|
| Change model | Kept | Kept |
| Rich Chat → Terminal | Kept, applied as launch flags | Kept but unused; the TUI does its own asking |
| Terminal → Rich Chat | Kept | Still there. "Don't ask again" clicked in a TUI is the harness's own rule, and Claude's is read by Rich Chat too |
| Start fresh, same harness | Kept | Cleared |
| Start fresh, different harness | Kept | Cleared |
| Move to a combination that cannot ask, while on Ask | Refused, with "Auto-approve this agent", plus "use Terminal" if that harness can ask in Terminal | - |

What carries is the agent's override. An agent on "Use worktree setting" keeps following the worktree.

## When a change takes effect

| Change | Rich Chat | Terminal |
|---|---|---|
| Ask → Auto-approve, on the agent | Immediately, including cards already open | After a restart, which the user triggers |
| Ask → Auto-approve, on the worktree or globally | New requests. Cards already open stay open | After a restart, which the user triggers |
| Auto-approve → Ask | A request that arrives from now on gets a card. The harness itself is switched into Ask at the **next message** | After a restart, which the user triggers |

How the switch at the next message happens:

| Harness | At the next message |
|---|---|
| Claude, Codex | We set the mode on the running session. No restart |
| OpenCode, omp, Grok, agy | We restart the agent's process and resume the conversation. Automatic, but it is a restart |

If the switch into Ask fails, the message fails. It never runs on Auto-approve instead.

## Rules that keep Ask honest

Ask is a guardrail against surprises, **not a sandbox**: an agent that may run commands can do anything the user can.

| Situation | Rule |
|---|---|
| Message sent while a Rich Chat request is pending | It queues and never answers the request. It can be steered into the turn once the card closes |
| **Another agent** runs `vst agent send` to a Terminal agent that is on Ask and showing an approval prompt | Refused with 409. A paste plus Enter would select "Yes" |
| A person sends from the composer, or an agent on Auto-approve sends to an agent on Auto-approve | Delivered, as today. An agent on Ask may not send to an agent that is actually running Auto-approve: a Terminal agent's launched level (a pending flip applies after a restart), a Rich Chat agent's level after the can't-ask fallback, a plain terminal (an arbitrary shell) and anything unknown count as Auto-approve (see Security). The same rule covers every other route that delivers or rewrites input for the target: reset (Start fresh / switch, which is also refused when the replacement would launch on Auto-approve), handoff, schedule, schedule edit, send-now and retry, the queued-turn edit, resubmit and promote routes, promote-notice, mode change (`PATCH /sessions/:id/mode`), attaching a new parent (`PATCH /sessions/:id/parent`; clearing the parent stays allowed), and the worktree and project terminal deliveries (checked against the delivery's target session). `permissions_route_table.rs` fails when a new mutating session route has no recorded decision |
| A CLI is older than its version floor | **Doctor warning only.** Nothing is blocked or hidden. Only **omp** (Rich Chat needs ≥19.7.0) and **OpenCode** (Terminal needs the v2 `--standalone` shape) check the installed version/shape before offering Ask, and both fail closed when it can't be read. Both checks run once per process in a background thread started at daemon boot (`warm_up`); nothing waits on them. Until one finishes, Ask on that cell is **pending**, which is not "can't ask": a launch, relaunch or turn that must Ask is refused with "Still checking the … version. Try again in a few seconds" and never runs on Auto-approve. OpenCode's Terminal check reflects the install at daemon start (restart to pick up an upgrade) |
| A harness whose Ask is supported but partial (agy Rich Chat: shell commands only) | The plugin's `ask_caveat(channel)` text is shown, never blocking, wherever Ask is chosen: the session permission popover and chat-options menu, the worktree and Settings pickers, the New agent composer chip, the onboarding permissions row, and the New/Edit mode dialogs (when the default is Ask). It is reported as `askCaveatJson`/`askCaveatTmux` on supported-clis and `askCaveat` on the session permissions snapshot. Harnesses without a caveat show nothing |
| Ask in Terminal, for a harness whose approval prompt we cannot detect | Not offered. Claude, Codex, Grok, omp, pi, agy and OpenCode have detectors today (Cursor's is detector-only: its Ask is not offered); each other harness needs one first. Terminal Ask also needs tmux |
| An agent creates another agent, with any `--parent` / `--no-parent` / `--permissions` flags | Clamped by the **calling** agent's level, on every route that starts an agent: new session, new worktree, new project with an agent, and starting a draft. The clamp is written once, as the child's explicit value |
| An agent tries to answer a card or loosen a level | Refused. Only a human caller can. The caller check relies on the session id the CLI sends, so it is not proof against a hostile agent |
| Global or worktree setting changes to Auto-approve while cards are open | Open cards stay open. Only an **agent-level** change answers that agent's cards |
| User allows a kind while more requests of that kind are queued | The queued ones of that kind are answered too |
| Two devices answer the same request | The first wins. The second gets "already answered" and never answers the next request |
| A client reconnects | Pending requests come back with session state. They are not event-only |
| A request is pending | The agent counts as busy for channel switch, Start fresh, model switch and Restart to apply |
| A new agent on Ask is told to name itself (`vst agent name`, from `agent-self-name*.md`) | That is a shell command, so under Ask it can raise one approval card before the agent's real work. Expected, not a bug: allow it once, or allow commands for this agent |
| A **new** agent would start on Ask but cannot ask | Refused, before any worktree or project is created |
| An **existing** agent inherits Ask from the worktree or global setting but cannot ask | It keeps auto-approving, including after a resume or daemon restart, and its chip says so: "Auto-approve · can't ask here" |
| An agent is set to Ask **itself** but cannot ask | Refused |
| An agent needs approval | It shows as "needs approval" (red `!`), ahead of a working sibling and ahead of an open or merged PR |
| Daemon restart or resume | Allowed kinds persist with the session. They clear on Start fresh or delete |

## Background

- [Research and options, with the competitor comparison](../.vibekit/reports/2026-12-15-agent-permissions-options.md)
- [Original design decision](../.vibekit/reports/2026-12-15-agent-permissions-decision.md) (this file wins where they differ)
