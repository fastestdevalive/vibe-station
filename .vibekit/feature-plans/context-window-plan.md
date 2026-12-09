# Plan: Context window — stop forcing 1M, forget window on model change

> Rich Chat claude sessions stop opting into the 1M beta; the meter shows whatever window the CLI really uses, for every harness.

**Issue:** limit-hard-coded-pr
**Branch:** `limit-hard-coded-pr`
**Status:** Done
**Advice:** `.vibekit/feature-plans/context-window-advice.md`

**Reference files:**
- Core logic: `rust/vst-agents/src/claude.rs` (`acp_meta`)
- Session state: `rust/vst-agents/src/json_agent_session/mod.rs` (`set_model`), `events.rs` (`merge_usage_into_state`)
- Mapping: `rust/vst-agents/src/normalize.rs` (`UsageUpdate`)
- UI (no change): `web-ui/src/components/chat/ContextMeter.tsx`

---

## Problem & Concept

- Claude Code now defaults to a 400K window (1M opt-in via `opus[1m]`-style aliases); vibe-station still shows 1M
- Cause is not a hard-coded number: `acp_meta` forces `betas: ["context-1m-2025-08-07"]` on every claude Rich Chat session, so the adapter truthfully reports 1M
- Secondary: after a model switch the old window is re-attached to window-less usage events until the new connection reports

## Out of Scope

- Adapter port (`claude-agent-acp-rs`) 200k seed / sending `size: 0` while non-authoritative — needs a live check first
- Migrating usage rows persisted before the fix (self-heals on next turn)
- New `AgentPlugin` method, wire/type change, web-ui change

## Requirements

| # | Requirement |
|---|-------------|
| 1 | No claude session is launched with the 1M beta; model still forwarded verbatim (`sonnet[1m]` still gets 1M) |
| 2 | A real model change clears `usage.context_window` (token counts kept); same model keeps it |
| 3 | A later window-less usage event does not bring the old window back |
| 4 | A new `usage_update` window replaces the stored one, also when smaller |

---

## Change Map

```
rust/vst-agents/src/
  claude.rs                      ~ drop forced beta
  json_agent_session/mod.rs      ~ clear window on change
docs/
  RICH-CHAT-ACP.md               ~ §8 claude row
```

| Today | After this plan |
|-------|-----------------|
| every claude Rich Chat session runs with the 1M beta → meter says 1M | CLI's own window (400K default, 1M for `[1m]` aliases) |
| model switch keeps the old window until the next `usage_update` | window unknown (token count only) until the new model reports |

---

## Research (verified against code)

- `rust/vst-agents/src/claude.rs:773` — `"betas": ["context-1m-2025-08-07"]` in `acp_meta` options: the only forcing ✔
- `claude.rs:801`, `:817` — doc comments say "`sonnet` (1M)", "1M window": stale ✔
- `rust/vst-agents/tests/registry_plugins.rs:190-193` — test pins the beta ✔
- `docs/RICH-CHAT-ACP.md:414` — "Up to 1M via betas" row ✔
- `rust/vst-agents/src/normalize.rs:548` — `size > 0` → `Some(size)`, else `None` ✔
- `rust/vst-agents/src/json_agent_session/mod.rs:715-737` — `set_model` bumps `model_generation` + disposes the connection on change, never touches `s.usage` ✔
- `json_agent_session/events.rs:88-113` — window-less new usage inherits `old.context_window` (both branches); a `Some` new window wins ✔
- `mod.rs:675` — `get_meta` reads `s.usage`, so `emit_meta()` after `set_model` broadcasts the cleared window ✔
- `web-ui/src/components/chat/ContextMeter.test.tsx` — "without a context window shows only the token count (no bar, no meter role)" already exists → no web-ui test added
- Other harnesses (codex, cursor, opencode, omp, agy, pi): no forcing anywhere; window comes only from their own `usage_update` ✔

---

## Implementation

### Phase 1 — drop the forced beta (A)

- [x] 1.1 `claude.rs:773` — remove the `"betas"` key from `acp_meta` options
- [x] 1.2 `claude.rs:801`, `:817` — reword comments: no fixed window; the CLI resolves it from the model alias
- [x] 1.3 `docs/RICH-CHAT-ACP.md:414` — row: CLI-managed; 1M only via a `[1m]` model alias; beta no longer sent
- [x] 1.T1 `registry_plugins.rs` `acp_meta_forwards_model_verbatim` — `betas` absent for `sonnet`, `sonnet[1m]`, `""`; model verbatim; empty model has no `model` key

### Phase 2 — forget the window on model change (B)

- [x] 2.1 `json_agent_session/mod.rs` `set_model` — inside `if changed`, `if let Some(u) = s.usage.as_mut() { u.context_window = None; }`
- [x] 2.T1 `tests/usage_merge.rs` — different model clears `context_window`, keeps `total_tokens`; same model keeps it
- [x] 2.T2 `tests/usage_merge.rs` — after the clear, a window-less `Result` usage leaves `context_window == None`
- [x] 2.T3 `tests/usage_merge.rs` — `Usage(400_000 window)` after stored 1_000_000 → 400_000
- [x] 2.T4 `tests/acp_normalize.rs` — `UsageUpdate::new(n, 0)` → `context_window == None`

### Gate

- [x] `nice -n 10 cargo fmt`; `cargo clippy -p vst-agents --all-targets -- -D warnings`; `cargo test -p vst-agents` (`CARGO_BUILD_JOBS=4`)

### Manual (not run here — no live claude turn)

- [ ] Rich Chat turn on `sonnet` and on `sonnet[1m]`; read `usage_update.size` (expect 400K / 1M)
- [ ] If a 200k adapter seed visibly flashes first, follow up in the port (send `size: 0` while non-authoritative) + bump `vendor/rust-acp/pins.toml`

---

## Files & Phase Impact

| File | Phase | Change |
|------|-------|--------|
| `rust/vst-agents/src/claude.rs` | 1 | beta removed, comments fixed |
| `docs/RICH-CHAT-ACP.md` | 1 | §8 claude row |
| `rust/vst-agents/tests/registry_plugins.rs` | 1 | assert no beta |
| `rust/vst-agents/src/json_agent_session/mod.rs` | 2 | clear window in `set_model` |
| `rust/vst-agents/src/json_agent_session/tests/usage_merge.rs` | 2 | 3 tests |
| `rust/vst-agents/tests/acp_normalize.rs` | 2 | size 0 → None |
| `web-ui/…/ContextMeter.tsx`, `api/types.ts`, `vst-types` | — | Unchanged |
