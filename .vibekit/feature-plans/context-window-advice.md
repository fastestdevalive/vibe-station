# Context window meter: advice

Read-only investigation, 2026-12-09. Nothing was run live (no turn against a real `claude`), so
the "what the CLI does without the beta" parts are from reading code, not from observation.

## Verdict

vibe-station does not hard-code a window *number* anywhere. It hard-codes the **opt-in**: every
claude Rich Chat session is launched with the 1M beta, so the adapter truthfully reports 1M.
Fix = stop forcing the beta, and drop the remembered window when the model changes. No new
`AgentPlugin` method, no wire/type change, no web-ui change.

## 1. Where a window is hard-coded or forced

| Harness | Place | What |
|---|---|---|
| claude (Rich Chat) | `rust/vst-agents/src/claude.rs:773` | `acp_meta()` puts `"betas": ["context-1m-2025-08-07"]` in `_meta.claudeCode.options` for every session. The adapter turns it into `--betas=...` (`claude-agent-acp-rs/src/process.rs:493`). **This is the only forcing in vibe-station.** |
| claude | `claude.rs:801`, `:817` | Comments only ("`sonnet` (1M)", "1M window"). Stale after the fix. |
| claude | `rust/vst-agents/tests/registry_plugins.rs:190-193` | Test pins the beta. |
| claude | `docs/RICH-CHAT-ACP.md:414` | Doc row says "Up to 1M via betas". |
| claude adapter (port, pinned `f58fc63`) | `claude-agent-acp-rs/src/usage.rs:14` | `DEFAULT_CONTEXT_WINDOW = 200_000`, a non-authoritative seed used until the CLI answers. |
| claude adapter | `usage.rs:107` | `\b1m\b` in model id / display name / description => seed 1,000,000. |
| codex, cursor, opencode, omp, agy, pi | none | No plugin forces or assumes a window. |
| web-ui | none | `ContextMeter.tsx` has no fallback number; `gallery/main.tsx:162` (200000) is demo data only. No `[1m]` label in any picker. |
| Terminal (tmux) channel | none | No meter, and the claude tmux launch passes no beta. |

## 2. Where each harness gets its real window

- **All Rich Chat harnesses:** `normalize.rs:548` maps ACP `usage_update.size` to
  `UsageInfo.context_window` (`size == 0` => `None`). The displayed window is whatever the
  adapter reports.
- **claude:** the adapter seeds (cache -> `1m` heuristic -> 200k default,
  `session_model.rs:1168`), then replaces the seed with the CLI's own answer: background
  `get_context_usage` -> `rawMaxTokens` (`control.rs:690`, applied at `session.rs:5097`) and the
  turn result's `modelUsage[model].contextWindow` (`session.rs:8378`). It reseeds on model
  switch (`session.rs:5650`). So once the beta is gone, the CLI's true window (400k default,
  1M for `opus[1m]`-style aliases) flows through unchanged.
- **codex:** live via the codex-acp port's `usage_update` (port source not checked); at-rest
  import reads `model_context_window` (`codex_import.rs:345`).
- **cursor, opencode, omp:** their own ACP agents; reported only if they send `usage_update`.
  Importers set `None` (`opencode_import.rs:35`, `omp_import.rs:406`, `claude_import.rs:114`).
- **agy:** `vst-agy-stream-acp` sends no `usage_update` at all => window unknown.
- **pi:** Terminal only => no meter.
- End-of-turn `PromptResponse` usage never carries a window (`acp_connection.rs:1431`).

Unknown already renders as unknown: `ContextMeter.tsx:19` shows the token count only, no bar,
no percentage.

## 3. Recommended fix

**A. Drop the forced beta** (`claude.rs:773`): delete the `"betas"` key. The model is already
forwarded verbatim, so a mode whose model is `opus[1m]` / `sonnet[1m]` still gets 1M, and a
plain alias gets the user's own Claude default. Update the two comments and the doc row.
Note `claude --help` (2.1.339) says `--betas` is "API key users only", so on a subscription
login the beta may already be a no-op; if a plain `sonnet` session still reports 1M after the
change, that is the CLI's own resolution and the meter is correct.

**B. Forget the window on model change** (`json_agent_session/mod.rs:715`, `set_model`): inside
the existing `if changed` block, set `s.usage`'s `context_window` to `None` (keep the token
counts). Today the old model's window stays in `state.usage` and
`merge_usage_into_state` (`events.rs:92-110`) re-attaches it to any later usage event that has
no window of its own, so it survives until the new connection's first `usage_update`. A new
`Some(size)` already replaces the old one, so no change is needed in the merge itself.

**C. No change:** `UsageInfo`, `web-ui/src/api/types.ts`, `ContextMeter.tsx`, other plugins.

**Known leftovers, deliberately not fixed here:**
- A session persisted before the fix reloads its last usage row (1M) from the transcript and
  shows it until its next turn reports. Self-heals; not worth a migration.
- The adapter's 200k seed is a guess that vibe-station would show as a real number if a
  `usage_update` goes out before the CLI answers. Check with one live turn on a plain model
  after A. Only if 200k visibly flashes, change the port to send `size: 0` while the window is
  non-authoritative and un-hinted, then bump `vendor/rust-acp/pins.toml`.
- Resuming a pre-fix chat that already holds more than the new window: the CLI will compact.
  Expected, but worth one manual check.

## 4. Tests

- `registry_plugins.rs` `acp_meta_forwards_model_verbatim`: assert
  `options.get("betas").is_none()` for `sonnet`, `sonnet[1m]` and empty model; model still
  verbatim.
- New in `json_agent_session/tests/usage_merge.rs`:
  - `set_model` to a different model clears `context_window`, keeps `total_tokens`; same model
    keeps it.
  - After that, an end-of-turn usage with no window leaves `context_window == None` (old 1M
    does not come back).
  - `UsageUpdate(size=400_000)` after a stored 1,000,000 yields 400,000 (window can shrink).
- `acp_normalize.rs`: `UsageUpdate::new(n, 0)` => `context_window == None`.
- `ContextMeter.test.tsx`: no window => no `role="meter"`, no bar, no "/ total", no percent
  (add if not already covered).
- Manual, once: Rich Chat turn on `sonnet` and on `sonnet[1m]`; read the `usage_update.size`
  in each.
