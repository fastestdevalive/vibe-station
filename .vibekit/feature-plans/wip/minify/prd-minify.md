<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# PRD: Rich Chat tool-block minify (default collapse)

> Settings toggle to default-collapse file/code-change tool rows in Rich Chat — same posture as shell commands today — for a denser transcript, especially on mobile.

**Status:** Draft
**Technical plan:** `.vibekit/feature-plans/pending/minify/plan-minify.md`

---

## Problem

- File/edit/write tool rows in Rich Chat auto-expand and show diffs — long agent turns scroll heavily on phone-sized viewports.
- Shell (`bash`/`execute`) entry rows already default collapsed; file mutations are the main remaining auto-expanded noise.
- No user preference exists — density is hard-coded per tool kind.

## Goals

- User can opt into compact Rich Chat where file/code-change tool blocks start collapsed like shell commands.
- Preference is daemon-persisted and follows the user across browsers/devices (same model as scroll map / theme).
- Manual expand/collapse per block still works; only the **default** changes.

## Non-goals

- No per-tool-kind matrix in v1 (no separate toggles for read vs edit vs write).
- No change to Terminal (tmux) channel transcripts.
- No auto-collapse of assistant prose, thinking blocks, or MCP/`other` tools (already collapsed).
- No server-side transcript mutation — display default only.

---

## Requirements

### 1. Settings

| ID | Requirement |
|----|-------------|
| S1 | Appearance settings exposes one control: **Minimize code changes** (on/off; wire `compactToolBlocks`). |
| S2 | Off = today's behavior (file/code mutations default expanded). |
| S3 | On = file/code-change tool **entry** rows default collapsed (chevron closed; diff hidden until expand). |
| S4 | Setting persists via existing `GET/PATCH /settings`; syncs live via `settings:updated`. |
| S5 | Default when unset: **off** (backward compatible). |

### 2. Rich Chat transcript behavior

| ID | Requirement |
|----|-------------|
| T1 | Affects only Rich Chat tool rows rendered by merged tool-run UI (edit/write/delete/move + diff-bearing rows). |
| T2 | Shell/execute rows stay collapsed by default regardless of the toggle. |
| T3 | Read/search/fetch/think rows stay collapsed by default regardless of the toggle. |
| T4 | User expand/collapse on a specific row is remembered for that row until toggled back to the new default (existing row-UI map semantics). |
| T5 | Changing the setting does **not** rewrite already-rendered row state — only rows whose default is still in effect pick up the new default. |
| T6 | Multi-tool run summary line behavior is unchanged in v1 (still expanded when lone run; collapsed summary for multi-tool bursts stays as today). |
| T7 | While a tool is in-flight inside a live turn, in-progress affordances (spinner, live run expansion rules) are unchanged. |

### 3. Copy & discoverability

| ID | Requirement |
|----|-------------|
| C1 | Control helper text mentions mobile / long transcripts as the primary benefit. |
| C2 | UI label uses **Minimize code changes**, not internal enum names (`compactToolBlocks` on wire). |

---

## Options considered

| Option | Pros | Cons | Decision |
|--------|------|------|----------|
| A — single boolean `compactToolBlocks` | Simple; matches user ask; one Appearance row | Can't tune per kind later without migration | ✅ chosen |
| B — enum `verbose` / `compact` / `minimal` | Room for presets | Over-designed for v1; naming overlap with "Rich Chat" | ❌ deferred |
| C — localStorage only | No daemon change | Doesn't sync across devices; breaks settings pattern | ❌ rejected |

**Option A — single boolean (chosen)** — one persisted flag, mirrors how users describe the feature.

---

## Resolved design questions

1. **Collapse run-level summary or only entry rows?** — **Entry rows only.** Run summary expansion rules stay unchanged; user asked specifically for file/code blocks.
2. **Where in Settings?** — **Appearance**, beside file scroll map — both are transcript/preview density prefs.
3. **Persist server-side?** — **Yes.** Same `Settings`/`PATCH`/`settings:updated` path as `fileScrollMap`.
4. **Field name on wire?** — **`compactToolBlocks: boolean`** (`Option<bool>` in Rust, absent = off).

---

## Screen layouts

### Appearance → Minimize code changes row

```
┌─────────────────────────────────────────────────────────────┐
│  Appearance                                                 │
│  …                                                          │
│  ┌──────────────────────────────────────┐   ┌─────────────┐ │
│  │  Minimize code changes               │   │  [ OFF|ON ] │ │
│  │  Collapse file-edit blocks in Rich  │   │  toggle     │ │
│  │  Chat by default (mobile-friendly).  │   └─────────────┘ │
│  └──────────────────────────────────────┘                   │
└─────────────────────────────────────────────────────────────┘
```

- Toggle commits immediately on change (optimistic + revert on error), same as scroll map.
- No confirm dialog.

### Rich Chat — compact ON vs OFF (entry row)

```
OFF (default)                         ON (compact)
┌─ ▾ Edit  foo.ts    −1 +2 ┐         ┌─ ▸ Edit  foo.ts  −1 +2 ┐
│  diff body visible        │         │  (body hidden)            │
└───────────────────────────┘         └───────────────────────────┘
```

- Header line (tool name + basename) always visible in both states.
- Edit/write rows show git-style `+N`/`−N` diffstat in the header (neutral for new files).

### Rich Chat — review follow-up (Phase 4)

| ID | Requirement | Done |
|----|-------------|------|
| R1 | Rename UI label to **Minimize code changes**; keep wire `compactToolBlocks` | [x] |
| R2 | Edit entry headers show aggregated line stats from `ToolDiff[]` | [x] |
| R3 | New/untracked writes use muted stats (no red/green) | [x] |
| R4 | Bash/read/MCP rows show no diffstat badge | [x] |

---

## Priority & sequencing

| Step | Delivers |
|------|----------|
| 1 | Wire type + daemon persist + WS broadcast |
| 2 | `useCompactToolBlocks` hook + Appearance toggle |
| 3 | `ToolRunSummary` entry default wiring + tests |

---

## Open questions

| # | Question | Proposed answer |
|---|----------|-----------------|
| 1 | Also collapse multi-edit runs at summary level? | No in v1 — see Decision 1 |
| 2 | Promote to default-on for mobile user-agent? | No — explicit user choice only |

---

## Checklist before finalising a PRD

- [x] Title and first line make scope clear without reading the body
- [x] Header block present, right after frontmatter
- [x] Non-goals are explicit
- [x] Every requirement is one crisp, testable line — no multi-sentence rows
- [x] All options have a recorded decision + rationale
- [x] Every new screen has an ASCII layout
- [x] Open questions are listed; none are buried in requirement text
- [x] Technical plan slug is linked in frontmatter once the plan exists