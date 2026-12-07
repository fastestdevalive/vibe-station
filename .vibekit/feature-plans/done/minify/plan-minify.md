<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: Rich Chat tool-block minify

> Daemon-persisted **Minimize code changes** setting (`compactToolBlocks` on wire); file/code mutation entry rows default collapsed when on.

**Issue:** _(user request — mobile-friendly Rich Chat density)_
**Branch:** `feat/minify-compact-tool-blocks`
**Status:** Done (final review CLEAN; user verified local + sandbox)
**PRD:** `.vibekit/feature-plans/done/minify/prd-minify.md`

---

## Problem & Concept

- Today `ToolRunEntryRow` defaults mutations expanded (`useRowOpen(..., !isBash && !isReadOnly && isMutation)` at `web-ui/src/components/chat/ToolRunSummary.tsx:204`)
- Bash/execute already default collapsed; user wants the same default for file/code edits via Settings
- Success: Appearance toggle → persisted `compactToolBlocks` → mutation entry rows respect it; manual toggles unchanged

## Requirements

| # | Requirement |
|---|-------------|
| 1 | `GET /settings` includes `compactToolBlocks?: boolean` (absent/false = off) |
| 2 | `PATCH /settings` `{ compactToolBlocks: true|false }` persists to `config.json` + emits `settings:updated` |
| 3 | Appearance row toggles the flag (optimistic + revert on failure), same UX as file scroll map |
| 4 | When on, mutation tool **entry** rows default `open=false`; when off, keep current default (`isMutation` expanded) |
| 5 | Shell/read/search/MCP rows unaffected |
| 6 | Unit tests cover wire round-trip, hook sync, and `ToolRunSummary` default wiring |

---

## Change Map

```
rust/vst-types/src/rest/
  settings.rs           ~ compactToolBlocks on Settings + Patch
rust/vst-types/src/
  ws.rs                 ~ settings:updated field
  events.rs             ~ ServerEvent variant field
rust/vst-routes/src/
  settings.rs           ~ parse + patch + broadcast
rust/vst-ws/src/
  broadcaster.rs        ~ forward new field
web-ui/src/
  api/types.ts          ~ Settings + WSEvent mirror
  api/mock.ts             ~ mock get/patch + emit
  hooks/useCompactToolBlocks.ts  + hook (clone useFileScrollMap shape)
  components/settings/AppearanceSetting.tsx  ~ toggle row
  components/chat/ToolRunSummary.tsx         ~ pass compact default into entry row
  components/chat/toolEntryDefaults.ts       + pure helper (mutation default)
```

| Today | After this plan |
|-------|-----------------|
| File edit tool rows auto-expand | User can default them collapsed via Settings |
| No persisted preference | `compactToolBlocks` in daemon settings, synced across tabs |
| Density hard-coded in `ToolRunSummary` | Default derived from settings hook |

---

## Research

- `web-ui/src/components/chat/ToolRunSummary.tsx:185-204` — `isMutation` gates default open; bash uses `isBash`; read-only kinds collapsed
- `web-ui/src/components/chat/ToolRunSummary.tsx:434-440` — run-level summary always `useRowOpen(..., true)` — **unchanged** (PRD Decision 1)
- `web-ui/src/components/chat/rowUiState.tsx:69-95` — `useRowOpen(key, dflt)` drops map entry when value equals `dflt`; user toggles survive until reset to new default
- `web-ui/src/hooks/useFileScrollMap.ts` — pattern for server-synced Appearance pref (boot `getSettings`, `settings:updated`, optimistic PATCH)
- `rust/vst-types/src/rest/settings.rs:41,66,73-77` — `file_scroll_map` on `Settings`/`PatchSettingsBody`; bool search flags show bool-in-config pattern
- `rust/vst-routes/src/settings.rs:170-177,441-479` — `parse_file_scroll_map` + patch merge + `SettingsUpdated` broadcast with effective value
- `rust/vst-routes/tests/utility_routes.rs:611+` — `file_scroll_map_defaults_persists_and_tolerates_bogus` — copy for bool field
- `web-ui/src/components/settings/AppearanceSetting.tsx:226-323` — scroll map `SegmentedControl` row placement target
- `web-ui/src/components/chat/ToolRunSummary.test.tsx:211-222` — tests assume edit diff rows start expanded; update + add compact case
- `web-ui/src/components/chat/ToolRunSummary.test.tsx:474-483` — MCP/other already collapsed — regression guard

---

## Architecture Diagram

```mermaid
flowchart LR
  AP[AppearanceSetting toggle] --> H[useCompactToolBlocks]
  H -->|PATCH compactToolBlocks| API[/api/settings]
  API --> CFG[(config.json)]
  API -->|settings:updated WS| H
  H --> TRS[ToolRunSummary ToolRunEntryRow]
  TRS -->|useRowOpen dflt| RUI[rowUiState map]
```

---

## Design Details

### System Boundaries

| Boundary | Contract | Errors | Source of truth |
|----------|----------|--------|-----------------|
| Client ↔ Daemon `GET/PATCH /settings` | `compactToolBlocks?: boolean` on `Settings`; patch body `{ compactToolBlocks?: boolean }` | Existing settings validation only | `~/.vibe-station/config.json` via `SettingsRoutes` |
| Daemon ↔ WS | `settings:updated { compactToolBlocks?: boolean }` partial event | N/A | Same config field |
| In-process UI | `useCompactToolBlocks(): [boolean, setter]`; default `false` when absent | PATCH failure → optimistic revert | Hook module snapshot |

### Data Model

| Field | Type | Storage | Default | Migration |
|-------|------|---------|---------|-----------|
| `compactToolBlocks` | `bool` | `config.json` camelCase key | absent/`false` = off | `#[serde(default)]` / optional on read — no backfill |

### API Contracts

**GET /settings** — add optional field:

```json
{ "compactToolBlocks": true }
```

**PATCH /settings**

```json
{ "compactToolBlocks": true }
```

→ `200 { "ok": true }` + `settings:updated` with the effective bool (same pattern as `fileScrollMap`).

### Key Decisions

| # | Decision | Where | Rationale |
|---|----------|-------|-----------|
| 1 | Entry-row default only, not run-summary | `ToolRunSummary.tsx:440` untouched | PRD §Resolved #1 — see Research |
| 2 | Boolean not enum | `settings.rs`, `types.ts` | PRD Option A |
| 3 | Pure `mutationEntryDefaultOpen(compact, isBash, isReadOnly, isMutation)` helper | `toolEntryDefaults.ts` | Keeps `ToolRunEntryRow` readable; unit-test matrix without RTL |
| 4 | Hook clones `useFileScrollMap` | `useCompactToolBlocks.ts` | Established sync pattern — see Research |
| 5 | No remap of existing rowUiState keys on setting change | `rowUiState.tsx` unchanged | PRD T5 — only unset rows pick up new default |

### CUJs

| CUJ | Steps | Expected |
|-----|-------|----------|
| Enable compact | Settings → Appearance → Compact tool blocks ON | PATCH; open chat with past edit tool → row collapsed until expand |
| Disable compact | Toggle OFF | New edit rows expand by default again |
| Cross-tab | Tab A toggles ON | Tab B receives `settings:updated`; new rows in B use collapsed default |
| Manual override | Compact ON → expand one edit row → toggle OFF | Expanded row stays until user collapses to new default |

### Risks / Open Questions

| # | Question | Notes |
|---|----------|-------|
| 1 | `useRowOpen` default changes when setting flips mid-session | Only rows without stored override update — document in release notes if confusing |
| 2 | Tests mock hook vs provider | Prefer `vi.mock("@/hooks/useCompactToolBlocks")` in `ToolRunSummary.test.tsx` |

---

## Implementation Phases

### Phase 1 — Wire type + daemon persist

- [x] **1.1** `rust/vst-types/src/rest/settings.rs` — add `compact_tool_blocks: Option<bool>` to `Settings` + `PatchSettingsBody`
- [x] **1.2** `rust/vst-types/src/ws.rs` + `events.rs` — add optional field on `SettingsUpdated` payload
- [x] **1.3** `rust/vst-routes/src/settings.rs` — parse from config (`raw.get("compactToolBlocks").and_then(|v| v.as_bool())`), merge on PATCH, include in GET + broadcast (mirror `file_scroll_map` block ~441-479)
- [x] **1.4** `rust/vst-ws/src/broadcaster.rs` — forward field if builder lists explicit fields
- [x] **1.5** `web-ui/src/api/types.ts` — mirror `compactToolBlocks?: boolean` on `Settings`, `PatchSettingsBody`, `settings:updated` event
- [x] **1.6** `web-ui/src/api/mock.ts` — persist + emit on patch

**Verify phase 1:**

- [x] **1.T1** Rust — `utility_routes.rs`: `compact_tool_blocks_persists` (GET default off, PATCH true, re-GET, config.json read)
- [x] **1.T2** Rust — `vst-types` serde round-trip `compactToolBlocks: true` camelCase
- [x] **1.T3** `api/mock.ts` test or existing settings mock test — patch emits `settings:updated` with field

### Phase 2 — Hook + Appearance UI

- [x] **2.1** Add `web-ui/src/hooks/useCompactToolBlocks.ts` (clone `useFileScrollMap.ts` with bool + default `false`)
- [x] **2.2** Add `web-ui/src/hooks/useCompactToolBlocks.test.ts` — seed from getSettings, WS update, revert on failed PATCH
- [x] **2.3** `AppearanceSetting.tsx` — new `Row` with label **Compact tool blocks**, helper copy per PRD C1, `Switch` or two-state toggle bound to hook

**Verify phase 2:**

- [x] **2.T1** `useCompactToolBlocks.test.ts` green
- [x] **2.T2** `AppearanceSetting.test.tsx` — toggle calls `updateSettings({ compactToolBlocks: true })`

### Phase 3 — ToolRunSummary wiring

- [x] **3.1** Add `web-ui/src/components/chat/toolEntryDefaults.ts` — export `mutationEntryDefaultOpen({ compactToolBlocks, isBash, isReadOnly, isMutation }): boolean`
- [x] **3.2** `toolEntryDefaults.test.ts` — matrix: compact on + mutation → false; compact off + mutation → true; bash always false; read-only always false
- [x] **3.3** `ToolRunSummary.tsx` — `ToolRunEntryRow` calls hook + helper for `useRowOpen` default (replace inline `!isBash && !isReadOnly && isMutation`)
- [x] **3.4** Update `ToolRunSummary.test.tsx` — existing expanded-edit tests default mock to `false`; new describe `compact tool blocks` with mock `true` asserts diff hidden until click

**Verify phase 3:**

- [x] **3.T1** `toolEntryDefaults.test.ts` green
- [x] **3.T2** `ToolRunSummary.test.tsx` — compact on → edit diff collapsed by default; expand click reveals body
- [x] **3.T3** `ToolRunSummary.test.tsx` — MCP/other regression (`474-483`) still passes unchanged
- [x] **3.T4** `cd web-ui && npm test -- --run ToolRunSummary toolEntryDefaults useCompactToolBlocks AppearanceSetting`
- [x] **3.T5** `cd rust && cargo test -p vst-routes compact_tool` (or full utility_routes if no filter)

### Phase 4 — Upstream file-edit renderer

- [x] Rename the Appearance label to **Minimize code changes** and retain the wire field.
- [x] Apply the preference to `FileEditTool` and preserve the existing `FileEditBlock` header and line counts.
- [x] Verify the setting label and that collapsed edit rows reveal the diff when expanded.

---

## Upstream review and post-merge hardening

- [x] Remove the separate line-count badge and its diff computation. Upstream’s file-edit renderer continues to show its existing counts. [Line-count review](https://github.com/fastestdevalive/vibe-station/pull/294#issuecomment-7486618528)
- [ ] Preserve the last explicit open or close action when a row’s default changes. Update the shared row state and test that opening and closing a row while compact mode is enabled preserves the explicit close when compact mode is disabled. Rows without an explicit action should continue to follow the current default. [Row state review](https://github.com/fastestdevalive/vibe-station/pull/294#discussion_r4818326759)
- [ ] Adopt the shared settings sync on main for compact tool blocks, theme, and file scroll map. Refresh on `ws:open` and test that clients catch up on settings changed while disconnected without overwriting a newer WebSocket update or an in-flight local write. [Reconnect review](https://github.com/fastestdevalive/vibe-station/pull/294#discussion_r4818326762)

The unchecked items are follow-up work after PR #294 merges.

---

## Files & Phase Impact

| File | Status | Phase | Description / Contract Change |
|------|--------|-------|-------------------------------|
| `rust/vst-types/src/rest/settings.rs` | Modified | 1 | `compact_tool_blocks` on Settings/Patch |
| `rust/vst-types/src/ws.rs` | Modified | 1 | WS payload field |
| `rust/vst-types/src/events.rs` | Modified | 1 | `ServerEvent::SettingsUpdated` field |
| `rust/vst-routes/src/settings.rs` | Modified | 1 | parse/patch/broadcast |
| `rust/vst-ws/src/broadcaster.rs` | Modified | 1 | Event forward (if explicit) |
| `rust/vst-routes/tests/utility_routes.rs` | Modified | 1 | Persist test |
| `rust/vst-types/tests/transcript_search_wire.rs` or new | Modified | 1 | Serde wire test |
| `web-ui/src/api/types.ts` | Modified | 1 | Hand-mirror settings types |
| `web-ui/src/api/mock.ts` | Modified | 1 | Mock settings field |
| `web-ui/src/hooks/useCompactToolBlocks.ts` | New | 2 | Server-synced bool hook |
| `web-ui/src/hooks/useCompactToolBlocks.test.ts` | New | 2 | Hook tests |
| `web-ui/src/components/settings/AppearanceSetting.tsx` | Modified | 2 | Toggle row |
| `web-ui/src/components/settings/AppearanceSetting.test.tsx` | Modified | 2 | Toggle interaction |
| `web-ui/src/components/chat/toolEntryDefaults.ts` | New | 3 | Pure default helper |
| `web-ui/src/components/chat/toolEntryDefaults.test.ts` | New | 3 | Helper matrix tests |
| `web-ui/src/components/chat/ToolRunSummary.tsx` | Modified | 3 | Wire hook + helper |
| `web-ui/src/components/chat/diff/FileEditTool.tsx` | Modified | 4 | Apply the compact default to upstream file-edit blocks |
| `web-ui/src/components/chat/ToolRunSummary.test.tsx` | Modified | 3 | Compact + regression |

---

## Checklist before committing a plan

- [x] Title and first line make scope clear
- [x] Header block present
- [x] Change Map present
- [x] Research cited by decisions
- [x] System boundary + API contract for settings field
- [x] Key Decisions with paths
- [x] Phased checklist + verify blocks
- [x] Files & Phase Impact complete
- [x] Self-containment bar — implementer needs only this file + PRD
