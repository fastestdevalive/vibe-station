# Review fix spec — minify follow-up

> Historical review spec. The standalone edit-count badge was dropped after rebasing onto upstream’s file-edit renderer. See the current Minify plan.

**Branch:** `feat/minify-compact-tool-blocks` (direct session, project dir)<br>
**Parent review:** user feedback after sandbox verify on :7188

## 1. Rename setting (UI only)

| Surface | Old | New |
|---------|-----|-----|
| Settings → Appearance label | Compact tool blocks | **Minimize code changes** |
| Helper / description | (update to match) | Mention collapsing file-edit blocks + scanning long turns on mobile |
| `web-ui/scripts/verify-minify.mjs` | `Compact tool blocks` selector | **Minimize code changes** |

**Keep wire field** `compactToolBlocks` / `compact_tool_blocks` unchanged (persisted config; no migration).

## 2. Git-style line stats on file **edit** entry rows only

**Scope:** Rich Chat `ToolRunEntryRow` headers for file/code **mutation** rows that show a path + diff (edit/write with structured diff), **not** bash/read/MCP/run-summary.

**Display:** trailing badge like git diffstat: `-3` deletions, `+7` additions (omit zero sides).

**Counting:** reuse existing diff pipeline — aggregate `ToolDiff[]` via `diffLinesToHunks` + `summarizeDiffLines` from `web-ui/src/preview/` (or equivalent pure helper in `toolFormat.ts` / new `toolDiffStats.ts`).

**Colors (only if trivial):**

- **Tracked-ish edit** (has non-empty `oldText` on at least one hunk, or `toolKind === "edit"` with real old/new): use existing theme tokens for removed/added (grep `diff-line--added` / `--pr-` / commit diffstat styles).
- **New/untracked file** (write or diff where every hunk has empty/missing `oldText`): same numbers, **neutral/muted** text — no red/green.

Do **not** add a server round-trip for `git ls-files` unless already on the wire; heuristic above is enough.

**Placement:** in the collapsed header row (visible when compact/minimize is on), right side near status icons — don't break mobile layout (flex, shrink-0, small tabular nums).

## 3. Tests

- Unit: line stat helper (mixed hunks, write-only, edit with deletions).
- `ToolRunSummary.test.tsx`: edit row header shows `+N`/`-N`; compact default still works.
- Update `AppearanceSetting.test.tsx` + `verify-minify.mjs` label strings.

## 4. SDLC / docs

- Patch `prd-minify.md` + `plan-minify.md` UI copy (C1/C2, requirement tables) — add checklist items for this follow-up, mark `[x]` when done.
- Do **not** commit `web-ui/package-lock.json`.

## 5. Verify

```bash
cd web-ui && npm test -- --run ToolRunSummary toolEntryDefaults useCompactToolBlocks AppearanceSetting toolDiffStats 2>/dev/null || npm test -- --run ToolRunSummary AppearanceSetting
scripts/ci-local.sh --only rust   # should be unchanged; skip if no Rust edits
```

Sandbox already on **http://localhost:7188** — manual: Settings → Minimize code changes; open Rich Chat with edit tools.

## 6. Commit

One focused commit on current branch, message like:<br>
`feat(chat): rename compact setting; show edit line stats in tool headers`