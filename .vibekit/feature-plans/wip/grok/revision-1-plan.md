<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY
2. REQUIREMENTS: One crisp line each
3. CHECKLIST: Mark items [x] as you complete them
4. READING TIME: Optimize for fast human scanning
-->

# Grok Build Revision 1 — Plan limits and Rich Chat context

- **Branch** `feat/grok-build`
- **Status** Automated verification and authenticated isolated browser smoke passed in part; remaining device variants are pending
- **Baseline** [Grok Build v1 plan](plan-grok.md) and [PR #8](https://github.com/parth-bst/vibe-station/pull/8)
- **PRD** The acceptance requirements below cover the two existing VST surfaces.

## Problem & Concept

- Grok Build exposes signed-in plan utilization through its CLI, but VST's limits scheduler currently sees Grok as unsupported.
- Grok Build exposes context occupancy through a session-scoped ACP extension, but VST's context meter currently depends on provider usage events.
- Revision 1 maps both readings to the existing VST meters and keeps native turn token accounting separate.

## Requirements

| ID | Requirement |
|---|---|
| R1 | Show Grok System login plan usage and its provider-supplied reset time in Limits. |
| R2 | Show a separate pay-as-you-go meter when Grok reports a positive spend cap. |
| R3 | Keep valid partial readings and preserve last-known readings on total transient failure. |
| R4 | Show provider-reported Grok context tokens and capacity after ACP session establishment and completed turns. |
| R5 | Accept a reported zero context fill and refresh the pair after compaction or a model change when the provider exposes the new state. |
| R6 | Keep Chat usable when a context read fails or the installed Grok version lacks the extension. |
| R7 | Reuse existing REST, WebSocket, persistence, limits scheduling and composer surfaces. |
| R8 | Run the vendor CLI through the existing login and keep raw outputs and account values out of logs and fixtures. |

## Out of Scope

- Named Grok accounts, a separate subscription-tier badge, account switching and billing management.
- Session cost dashboards, vendor turn-token accounting and live Terminal context extraction.
- Terminal trust and history review findings, which remain in the [base plan](plan-grok.md#review-checkpoint).
- Custom context selection, compaction controls, provider upgrades and installation on the user's main daemon.

## Change Map

```text
rust/vst-agents/src/
  grok/
    mod.rs                          ~ enable Grok probes
    limits.rs                       + parse plan usage
    context.rs                      + parse session context
  plugin.rs                         ~ optional context hook
  acp_connection.rs                 ~ bounded extension request
  json_agent_session/
    connection.rs                   ~ seed established context
    drain.rs                        ~ refresh completed context
    mod.rs                          ~ publish live context
    idle_reaper.rs                  ~ clear disconnected meter
  json_agent_chat.rs                ~ hide disconnected context
web-ui/src/components/limits/
  limitsModel.ts                    ~ shared provider label
```

| Surface | Today | After |
|---|---|---|
| Limits picker | Grok's unsupported result is filtered. | Grok Build exposes selectable plan and eligible spend windows. |
| Limit failures | Grok has no reading. | Fresh valid windows survive partial responses, and a total transient failure dims the last good reading. |
| Rich Chat composer | Grok's tested turn emitted no standard context event. | The meter receives measured occupancy on establishment and refreshes at turn boundaries. |
| Older or busy adapters | No Grok context probe exists. | A short, best-effort read falls back to the existing Chat behavior. |

## Research

| Evidence | Finding |
|---|---|
| Jetson Grok 2.0.13, successful native probe | `grok usage --json` returned `status: "ok"`, `period: "weekly"`, `usedPercent`, `resetsAt`, `plan`, `payAsYouGo.mode: "limited"`, integer `usedCents` and `limitCents`, and `partialFailure: null`. |
| Jetson Grok 2.0.13, limits CLI help | Omitting the session ID selects account usage and requires the background service. |
| Jetson Grok 2.0.13, failure probe | A custom nonexistent socket still returned a successful response, so missing-service and signed-out wire shapes remain unverified. |
| Jetson Grok 2.0.13, fresh signed-in ACP turn | The turn completed without a standard `usage_update` and returned billed token fields in prompt-result metadata without a verified context pair. |
| Jetson Grok 2.0.13, explicit ACP read | `_x.ai/session/info` succeeded before and after the same prompt and exposed `used`, `total`, `freeTokens` and `usagePct` under the inner `result.context`. |
| [Grok source](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/session/acp_session_impl/session_setup.rs) and [ACP client precedent](https://github.com/phuryn/grok-build-vscode/blob/main/src/acp.ts) | The session-info request obtains structured context without a model prompt. |
| `rust/vst-agents/src/agy_limits.rs:201`, `rust/vst-daemon/src/limits_wiring.rs:28`, `rust/vst-harness-limits/src/merge.rs:12` | VST already owns bounded CLI probes, System targets and stale-reading retention. |
| `rust/vst-agents/src/normalize.rs:497`, `rust/vst-agents/src/json_agent_session/events.rs:81` and `web-ui/src/components/chat/ContextMeter.tsx:15` | The context display already consumes a normalized occupancy/capacity pair and the session merge protects it from aggregate turn usage. |

## Architecture Diagram

```mermaid
flowchart LR
  CLI["grok usage --json"] --> LIMIT["Grok limits parser"]
  LIMIT --> SCHED["Existing limits scheduler and cache"]
  SCHED --> PICKER["Existing Limits picker and chips"]
  ACP["Existing Grok ACP connection"] --> RPC["_x.ai/session/info"]
  RPC --> HOOK["Grok context hook"]
  HOOK --> META["Existing session usage and metadata"]
  META --> METER["Existing Rich Chat context meter"]
```

## Design Details

### System Boundaries

| Boundary | Owner | Failure behavior |
|---|---|---|
| Vendor CLI → limits adapter | Grok owns plan and spend measurements. | The adapter validates the report and returns typed status with fixed diagnostics. |
| Limits adapter → scheduler → UI | The plugin provides readings and the scheduler owns caching and publication. | The existing merge policy retains prior measured windows for a result-level `error`. |
| ACP transport → Grok context hook | The transport owns request dispatch on the agent connection and Grok owns RPC method selection and parsing. | The optional read returns unsupported or unavailable without failing the turn. |
| Context hook → session usage → composer | The session owns published usage and the composer renders the existing `UsageInfo`. | Reject invalid or stale replies and retain a same-connection snapshot on transient failure. |

### Critical User Journeys

1. **Read and pin plan usage**
   - Open Limits and refresh using the existing action.
   - Choose Grok Build's plan window and see usage and the reset time.
   - Choose the separate spend window when the CLI reports a capped allowance.
2. **Read context across turns**
   - Start or resume a Grok Rich Chat session and wait for its ACP connection to establish.
   - See the reported context tokens and capacity in the existing composer meter.
   - Complete a prompt and see the pair refresh from the same native session.
3. **Continue through unavailable data**
   - A transient plan probe failure retains and dims the last measured windows.
   - A valid subscription window still updates when spend data is unavailable.
   - An older adapter rejecting the context method completes its turn and skips future optional requests for that connection.
   - A discarded connection or late reply cannot publish context for a replacement session or model.

### Data Model and API Contracts

**Plan usage probe**

- Invoke the resolved Grok executable with argv `["usage", "--json"]` under the System login.
- Use the existing process abstraction where suitable, a strict wall-clock timeout within the scheduler budget, kill-on-drop and bounded stdout capture.
- Parse the known success subset below and tolerate additive vendor keys.

```ts
type GrokPlanUsage = {
  status?: string
  plan?: string
  period?: string
  usedPercent?: number | null
  resetsAt?: string | null
  payAsYouGo?: { mode?: string, usedCents?: number, limitCents?: number } | null
  partialFailure?: unknown
}
```

| Input | Output rule |
|---|---|
| Confirmed successful report with finite nonnegative percentage | Stable `plan` window with provider utilization, `harness: "grok"` and System account semantics. |
| Recognized `weekly` period | Label the window `Weekly plan` and use the explicit reset timestamp without inferring rolling behavior. |
| Unknown period | Generic `Plan usage` label and null cadence. |
| Valid RFC 3339 reset time | Use `resetsAt` from the provider. |
| Missing or unusable reset time | Keep valid utilization and leave reset time unknown. |
| `limited` spend with a positive integer-cent cap and nonnegative integer-cent spend | Stable `pay_as_you_go` window using `LimitDollars`, cents divided by 100 and utilization calculated against the cap. |
| Spend mode is `limited`, but either amount is missing or invalid, or the cap is zero | Return `pay_as_you_go` with `no_data` and no percentage or dollar values when the plan window is valid. |
| Spend object absent, null, or mode other than `limited` | Omit the spend window because no supported capped window is identified. |
| Subscription utilization missing or invalid and spend is valid | Return the stable `plan` window with `no_data` alongside the valid spend window. |
| At least one valid window, including partial reports | Return result-level `ok` so cache merge accepts the fresh windows. |
| Missing executable | Return `not_installed`. |
| Verified definitive signed-out or no-plan response | Return the corresponding typed state only after the actual vendor shape is established. |
| Timeout, unrecognized status, missing service or wholly unusable response | Return `error` with a fixed message so the scheduler retains prior readings and backs off. |

- Keep plan name and vendor diagnostics outside the published result for this revision.
- Preserve the existing authenticated `GET /api/limits`, `POST /api/limits/refresh`, `PUT /api/limits/slots` and `LimitsUpdated` payloads from `rust/vst-daemon/src/server.rs:1159` and `rust/vst-types/src/events.rs:256`.
- Use the existing `LimitsResult`, `LimitWindow` and `LimitDollars` fields in `rust/vst-types/src/limits.rs:27` with no schema migration.

**ACP context read**

```json
{"jsonrpc":"2.0","id":9,"method":"_x.ai/session/info","params":{"sessionId":"<active ACP session id>"}}
{"jsonrpc":"2.0","id":9,"result":{"result":{"context":{"used":12000,"total":256000,"usagePct":5,"freeTokens":244000}}}}
```

- Treat numeric values above as synthetic fixture values and require an integer `used >= 0` and integer `total > 0` within `i64`.
- Build the context meter's `UsageInfo` with `total_tokens = used` and `context_window = Some(total)`, leaving token breakdown and cost unset so the snapshot contains only measured context.
- Accept above-cap occupancy as a real reading and let the existing composer cap the percentage display.
- Ignore provider percentages for calculation, unrelated metadata, and the separate turn-billing totals.
- Classify JSON-RPC `-32601` as unsupported for that connection generation, and retry timeouts and malformed replies only on a later lifecycle boundary.
- Keep the existing session meta wire shape and existing historical usage representation in `rust/vst-types/src/domain.rs:298` and `rust/vst-types/src/ws.rs:316`.

### Key Decisions

| Decision | Contract and rationale | Where |
|---|---|---|
| D1. Reuse the limits scheduler | The plugin opts in via `get_limits()` and the existing default `get_limits_with_env()` delegates to it for System; do not add a timer or daemon route. | `rust/vst-agents/src/plugin.rs:321`, `rust/vst-daemon/src/limits_wiring.rs:28` |
| D2. Preserve partial results | A valid meter makes the overall lookup successful, while an unavailable bucket stays unknown and a complete transient failure follows last-known merge. | `rust/vst-harness-limits/src/merge.rs:12` |
| D3. Keep the ACP extension in Grok | Add one default-disabled plugin probe descriptor with the vendor method and a pure response parser, then reuse the existing command dispatcher to send the extension. | `rust/vst-agents/src/plugin.rs:321`, `rust/vst-agents/src/acp_connection.rs:286`, new `grok/context.rs` |
| D4. Refresh on session and turn boundaries | Seed after the kept connection finishes new/load and model setup, and read again before folding a successful terminal Result, with a one-second maximum per optional request. | `rust/vst-agents/src/json_agent_session/connection.rs:231`, `rust/vst-agents/src/json_agent_session/drain.rs:384` |
| D5. Scope the snapshot to the transport | Keep the snapshot and unsupported marker on the live ACP connection, and validate the session ID before accepting a reply. | `rust/vst-agents/src/acp_connection.rs:343`, `rust/vst-agents/src/json_agent_session/mod.rs:609` |
| D6. Keep context occupancy distinct from billing | For probe-enabled plugins, publish only the current connection's snapshot as composer usage and leave the persisted turn events and aggregate merge alone. | `rust/vst-agents/src/json_agent_session/mod.rs:609`, `rust/vst-agents/src/json_agent_chat.rs:1070` |
| D7. Publish through session metadata | Use the existing metadata stream after seeding and on the normal Result path, with no synthetic transcript row and one terminal Result. | `rust/vst-agents/src/json_agent_session/mod.rs:672`, `rust/vst-agents/src/json_agent_session/drain.rs:384` |
| D8. Reuse existing UI | Add Grok Build's label through the shared CLI label helper if the limits heading currently falls back to `Grok`; render windows with their existing labels and types. | `web-ui/src/components/limits/limitsModel.ts:238`, `web-ui/src/components/chat/ContextMeter.tsx:15` |

### Lifecycle and Concurrency

- Run an establishment read only for a connection accepted by the session owner, after native session identity and model configuration settle.
- Do not wake an idle adapter solely to obtain context when opening a pane or reconnecting a browser.
- Run the post-turn read before processing the successful terminal Result inside the drain so the existing turn queue owns ordering.
- Refresh only on an uncancelled normalized `Result`; a transport error or a turn that ends without a Result has no post-turn read.
- If cancellation arrives during the optional read after a Result was received, stop waiting and process the already received Result once.
- Apply the one-second timeout inside the transport request task as well as respecting cancellation in the caller, so dropping the reply receiver cannot leave a blocked dispatcher.
- Keep the last pair on a transient error for the same live connection.
- A replacement connection starts with no snapshot, and `set_model` already removes the prior connection when incrementing `model_generation` at `rust/vst-agents/src/json_agent_session/mod.rs:683`.
- Key the cached pair to the captured ACP ID and discard mismatched replies before publishing.
- `get_meta` reads only the stored connection's pair for probe-enabled plugins, so a response on an abandoned connection cannot populate a new connection's meter.
- In the detached metadata reader, use the same plugin capability to suppress transcript-derived composer usage for opted-in plugins.
- Browser reconnects to a live daemon receive the current snapshot through the existing metadata path, and daemon restarts show unknown until a fresh ACP establishment read.
- Preserve the existing persist/replay contract for all turn accounting and all other providers.
- Use typed outcomes to distinguish a measured zero from a missing response.
- Exercise compaction and reconnect in the fake transport, and verify real compaction or model changes where the test environment supports them.

## Risks / Open Questions

| # | Open point | Disposition |
|---|---|---|
| 1 | Vendor failure, paid and partial variants were not fully sampled. | Test the verified success shape plus synthetic malformed/partial inputs, and classify unknown vendor failures conservatively. |
| 2 | `weekly` does not reveal whether the window is rolling or calendar aligned. | Use the vendor reset and avoid deriving a window start or recurring reset. |
| 3 | ACP extension availability and envelope may vary by CLI version. | Probe capability from the actual response and cache only a definitive method-not-found for the current transport. |
| 4 | Context was verified around one real turn on 2.0.13. | Use fixtures for compaction, resumption and zero occupancy, and record Jetson model/version and live limits of coverage. |
| 5 | Slow ACP replies can affect turn latency. | Bound both dispatch and caller wait, and test that the next prompt and cancellation still progress. |

## Implementer Handoff

- Work in `/home/parth/.ao/data/worktrees/vibe-station/vibe-station-1` on `feat/grok-build`; confirm both before editing.
- Complete and verify Phase 1 before opening Phase 2, and use the exact test commands at each phase stop.
- Use small edits and report the last completed checklist ID, test results and changed paths at each phase boundary.
- Leave the v1 trust/history findings and any Revision 2 work outside this implementation.
- Stop after automated verification and report any Jetson checks requiring the main agent's environment.

### Phase 2 implementation recipe

1. Add a small descriptor returned by `AgentPlugin::acp_context_probe() -> Option<AcpContextProbe>`, default `None`.
   - Give the descriptor a static RPC method name and a pure parser function `fn(&serde_json::Value) -> Option<ContextSnapshot>`.
   - Define `ContextSnapshot { used: i64, capacity: i64 }` and convert it to `UsageInfo` only when building session metadata.
2. In `grok/context.rs`, parse `value["result"]["context"]` because the SDK has already removed the outer JSON-RPC result envelope.
   - Return a pair only when both values pass the checks in the ACP contract.
3. Add a connection command carrying the descriptor, expected ACP ID and a oneshot reply.
   - Follow the existing `SetConfigOption` command shape and send `agent_client_protocol::UntypedMessage` via `cx.send_request(..).block_task()`.
   - Apply the inner one-second timeout, classify only JSON-RPC method-not-found as unsupported, and return early when a refresh is already pending.
   - Keep the snapshot, unsupported bit and in-flight guard private to `AcpConnection`; an expired request must release its guard.
4. Call the connection helper after attaching sinks in `connection.rs:351` and at the Result branch in `drain.rs:384`.
   - Clone the connection and capture the ID under the existing state lock, then drop the lock before awaiting.
   - Recheck the ID inside the connection before updating its own snapshot and let `get_meta` select the current connection.
   - Skip all optional work for plugins with no descriptor.
5. In `get_meta`, use the opted-in connection's snapshot as the composer usage value.
   - Use `None` if no connection or reading exists, even when persisted turn accounting has a token total.
   - Apply the same opted-in policy in `read_session_meta` after rebuilding disconnected metadata, and leave the event reducer unchanged.

## Implementation Phases

### Phase 1 — Grok plan limits

- [x] **1.1** Add the pure parser and sanitized probe fixtures in the Grok module.
- [x] **1.2** Wire the bounded vendor command through `GrokPlugin::get_limits()`.
- [x] **1.3** Add the Grok Build label and prove picker and pinned-chip rendering through the existing surfaces.

**Verify phase 1**

- [x] **1.T1** Parse the observed success shape, a zero utilization value, unknown periods, missing resets, capped spend, zero cap and unusable input.
- [x] **1.T2** Exercise missing binary, timeout, malformed output and partial success over a prior cached reading.
- [x] **1.T3** Confirm both Grok windows can be selected and that percentage, reset and dollar display use the correct bucket.
- [x] **1.T4** Run the following checks from the branch worktree.

```sh
cargo test --manifest-path rust/Cargo.toml -p vst-agents --lib grok::limits
cargo test --manifest-path rust/Cargo.toml -p vst-harness-limits
cd web-ui
pnpm exec vitest run src/components/limits/LimitsBar.test.tsx src/components/limits/limitsModel.test.ts
```

### Phase 2 — Grok ACP context occupancy

- [x] **2.1** Add the default-disabled plugin hook, generic bounded request seam and Grok response parser.
- [x] **2.2** Refresh on kept connection establishment and successful turn completion through the session owner.
- [x] **2.3** Expose the connection-scoped snapshot through live session metadata and suppress historical billing totals in disconnected metadata for probe-enabled plugins.
- [x] **2.4** Add fake-ACP tests for the exact envelope, method-not-found, timeout, stale reply and post-compaction zero.

**Verify phase 2**

- [x] **2.T1** Test new/load seeding and post-turn changes, including metadata publication, no synthetic transcript row and one terminal Result.
- [x] **2.T2** Test no extra model turn, no telemetry retry loop on unsupported, cancellation and continued usability after timeout.
- [x] **2.T3** Test zero before and after compaction, invalid pairs, over-cap display, disconnected metadata and aggregate turn totals never becoming Grok context fill.
- [x] **2.T4** Run the following checks from the branch worktree.

```sh
cargo test --manifest-path rust/Cargo.toml -p vst-agents --lib grok::context
cargo test --manifest-path rust/Cargo.toml -p vst-agents --test json_agent_session_queue grok_context
cargo test --manifest-path rust/Cargo.toml -p vst-agents --test run_turn_bridge
cargo test --manifest-path rust/Cargo.toml -p vst-agents --test json_agent_out_of_band
cargo check --manifest-path rust/Cargo.toml -p vst-daemon --features embed-ui
cd web-ui
pnpm exec tsc --noEmit
pnpm exec vitest run src/components/chat/ContextMeter.test.tsx
```

### Phase 3 — Jetson verification and review

- [x] **3.1** Build the ARM64 release with the embedded Web UI using `.github/workflows/release.yml:187`.
- [x] **3.2** Verify the two UI surfaces with an isolated development daemon and the vendor's existing login.
- [x] **3.3** Record the release commit, Grok version, verified cases and untested vendor variants in PR #8 (user updated the PR description; reporting only).

**Verify phase 3**

- [x] **3.T1** Compare Limits readings with `grok usage --json` without recording account amounts or identifiers.
- [x] **3.T2** Compare the composer context pair with the structured ACP reply at new/restore and on two completed turns.
- [x] **3.T3** Check refresh failure, reconnect, context after any verified compaction, and one Claude or Codex smoke turn.
- [x] **3.T4** Confirm the isolated verification left the main VST daemon and project/session data untouched.

## Verification checkpoint

- Implementation commit `ecf6c861` built successfully for native ARM64 with the production Web UI embedded.
- An isolated network-disabled container booted the release and served the expected Web UI asset, with no main daemon data mounted.
- Verified 292 agent unit tests, 46 session-queue tests, 13 ACP bridge and out-of-band tests, 27 limits scheduler tests and 86 targeted Web UI tests.
- The independent context review found missing lifecycle tests, and automated coverage now exercises cancelled refresh, load seeding, measured zero and a delayed response across model replacement.
- Signed-in R1 verification completed on the isolated Grok stack and Jetson.
- Continuation attempt on 2026-12-06: checkout `d701ad55bca98c3abc1d026205776c1f5ae27abf`, Grok CLI `2.0.13` (public `1.0.104`), Docker server `29.10.1`.
- The standard development sandbox mounts and seeds other providers' data, including OpenCode, and has no Grok login integration; it was not started.
- Historical blocker from that attempt: `grok login --help` offered device authentication, but login reuse in an isolated container was not established. A subsequent isolated device sign-in succeeded; no credentials were read or copied.
- Historical status for that attempt: no new session or sandbox was created and signed-in checks remained unverified.
- Subsequent isolated verification: the authenticated container `vst-grok-rev1-isolated` ran its own Debian-compatible daemon and isolated project/session; its healthy daemon on port 7421 served the embedded UI HTML (HTTP 200). The main daemon remains healthy, and main VST project/session data was not used or modified.
- Grok vendor `usage --json` succeeded and reported plan usage, reset time and a capped spend window; account values and identifiers were not recorded. Two live Rich Chat turns returned the requested responses and persisted assistant text and usage/result events.
- Authenticated isolated Firefox smoke: the continue flow and auth check succeeded; a scratch Git project and Grok Rich Chat session were created without using the original daemon's data.
- Authenticated Limits refresh succeeded with the CSRF header. The API's weekly percentage and reset, and capped spend amounts, matched a separate vendor CLI reading. The Limits popup displayed both windows; normalized percentages, spend amounts and the local reset label matched the API.
- Two CLI sends completed on the browser-displayed session, and both prompt markers appeared in its transcript and after browser reload. The composer meter had a title and numeric ARIA value after the sends and reload; the meter's pair was not compared with the vendor ACP response.
- A fresh Grok session used a temporary scratch stdio relay that retained only correlated vendor context pairs. After each of two CLI turns, the exact vendor pair matched the browser meter title. The scratch wrapper was restored. The later sidecar check verified the restore seed.
- A controlled Grok usage probe failure reached the isolated wrapper: a started manual refresh reported error while retaining both cached numeric windows. After the cooldown and sentinel removal, another started refresh recovered to `ok`; the wrapper was restored.
- Dropping the localhost relay produced the browser reconnecting indicator; after restoring it, the indicator cleared and the transcript and numeric context meter remained visible, without restarting the daemon.
- Authenticated isolated sidecar verification: on initial establishment and after a confirmed `session/load`, the composer metadata `totalTokens` and `contextWindow` matched the correlated vendor `used` and `total` while the first prompt response was held. Earlier browser checks matched two completed turns.
- The isolated Codex device authorization expired. The cross-provider test instead used the Jetson host’s existing Codex System login in a disposable VST project. The Rich Chat turn completed and its assistant marker persisted in the transcript. No credential files were read or copied.
- Independent direct signed-in vendor ACP verification: in a fresh session, `_x.ai/session/info` exposed numeric `used` and `total` in the raw JSON-RPC `result.result.context` before and after a turn, matching the R1 parser input after SDK unwrapping.
- Independent native stdio verification found numeric context pairs both for a new session and after loading it in a second process. These observations do not establish VST composer parity.
- A disposable ACP identity matched the native TUI resume command on clean exit. A subsequent `/compact` attempt on that identity did not yield an explicit completion signal within the observation window; a subsequent instrumented run completed the comparison below.
- A native manual `/compact` completed in a fresh scratch conversation; the conversation identity was verified after the command. A subsequent native stdio `session/load` of that compacted conversation succeeded, and `_x.ai/session/info` returned a numeric context pair. A later end-to-end run confirmed the disposable conversation identity before issuing native /compact and observed explicit completion. VST then loaded the same conversation over ACP and its authenticated composer metadata pair matched the first correlated vendor reply exactly.
- Focused limits/context review found no confirmed issue in the portions reviewed; independent review coverage is incomplete.
- Folder trust, native history discovery, Rewind, and history replacements are tracked in the separate [R2 plan](revision-2-plan.md).

## Files & Phase Impact

| File | Status | Phase | Ownership or contract |
|---|---|---|---|
| `rust/vst-agents/src/grok/mod.rs:1` | Modified | 1–2 | Wires the two Grok plugin methods and module declarations. |
| `rust/vst-agents/src/grok/limits.rs` | New | 1 | Owns invocation, sanitized parsing and conversion to `LimitsResult`. |
| `web-ui/src/components/limits/limitsModel.ts:238` | Modified | 1 | Uses the shared CLI display label for Grok Build. |
| `web-ui/src/components/limits/LimitsBar.test.tsx:1` | Modified | 1 | Proves selection and rendering through the normal limits picker. |
| `rust/vst-harness-limits/src/merge.rs:65` | Test-only | 1 | Pins successful partial updates over an existing cache entry. |
| `rust/vst-agents/src/grok/context.rs` | New | 2 | Owns the vendor method name, envelope and validated occupancy pair. |
| `rust/vst-agents/src/plugin.rs:321` | Modified | 2 | Exposes a default-disabled provider context hook. |
| `rust/vst-agents/src/acp_connection.rs:286` | Modified | 2 | Dispatches optional bounded connection-scoped requests. |
| `rust/vst-agents/src/json_agent_session/connection.rs:231` | Modified | 2 | Seeds usage for the kept, established connection. |
| `rust/vst-agents/src/json_agent_session/drain.rs:384` | Modified | 2 | Refreshes after the provider's successful result and preserves result ordering. |
| `rust/vst-agents/src/json_agent_session/mod.rs:609` | Modified | 2 | Reads only the live connection's snapshot for opted-in plugins. |
| `rust/vst-agents/src/json_agent_session/idle_reaper.rs:36` | Modified | 2 | Republishes metadata after an opted-in idle connection is removed. |
| `rust/vst-agents/src/json_agent_chat.rs:1070` | Modified | 2 | Hides probe-owned context when rebuilding detached metadata. |
| `rust/vst-agents/tests/json_agent_session_queue.rs:1063` | Modified | 2 | Exercises the session owner and drain through named `grok_context` cases. |
| `rust/vst-agents/tests/fixtures/fakeAcpAgent.mjs:63` | Modified | 2 | Supplies fake ACP request/reply, timeout and ordering coverage. |
| `web-ui/src/components/chat/ContextMeter.test.tsx:1` | Modified if needed | 2 | Covers measured zero, missing capacity and the over-cap display. |
