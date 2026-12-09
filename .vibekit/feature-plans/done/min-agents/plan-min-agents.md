---
branch: ao/sdlc-plan-implement/root
status: wip
---

<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Minify the agent guide

## Requirements

| # | Requirement |
| --- | --- |
| 1 | Preserve the root title, introductory note, project-wide rules and all 25 original topic headings. |
| 2 | Route each topic to one owner with Who, Where, What and When records. |
| 3 | Require vibekit for SDLC and document its slash commands, plan state and standalone skills. |
| 4 | Provide a standalone index check and replay real questions against both layouts. |

## Change Map

```text
AGENTS.md                  ~ routing index
docs/                      ~ topic owner docs
  agent-guide/             + topic and maintenance guides
scripts/
  check-agents-index.py    + documentation check
```

| Today | After |
| --- | --- |
| Every session receives 790 lines of guidance. | Every session receives a short index and reads matched topics. |
| SDLC references feature plans in the architecture section. | The root rules name vibekit and the index points to its workflow. |

## Design Details

- Preserve original topic text and headings where practical, and change links whose relative paths move.
- Keep older TypeScript snippets as historical context beside the current Rust owners.
- Preserve the repository-root path used by the prompt loader and leave diagnostic strings untouched.
- Scope the validation script to the root index and index-maintenance rules. Checks for new inbound links and text preservation belong to this migration.
- Record the map in the table for reference during migration.

| Original section labels | Destination |
| --- | --- |
| Architecture | `docs/ARCHITECTURE.md` |
| CLI, Draft promotion | `docs/API-CONTRACT.md` |
| Terminal, Tools rail, Search / "..." / toggle chip, Dashboard layout pref | `docs/agent-guide/workspace-layout.md` |
| Session status in a pane, Status indicators | `docs/STATUS-INDICATORS.md` |
| Agent plugin, Three unrelated things named "skill" | `docs/PLUGINS.md` |
| Accounts | `docs/MULTI-ACCOUNT.md` |
| Terminal delivery safety, WebSocket | `docs/agent-guide/terminal-runtime.md` |
| UI terminology | `docs/RICH-CHAT-ACP.md` |
| Killing processes you started, Docker dev sandboxes | `docs/agent-guide/development-sandbox.md` |
| HTML rendering, Artifacts, File scroll map | `docs/agent-guide/content-preview.md` |
| Review comments, Draft text sync, @-mentions | `docs/agent-guide/composing-messages.md` |
| Transcript search, Find in chat + turn chain | `docs/agent-guide/transcript-navigation.md` |

## Implementation Phase 1

- [x] **1.1** Inventory all sections, repository references, CI, imports and string assertions.
- [x] **1.2** Move guidance into the owners above and update direct references in adjacent docs.
- [x] **1.3** Write the root index and the vibekit and index-rules guides.
- [x] **1.4** Add a dependency-free index checker.

**Verify phase 1**

- [x] **1.T1** Run `python3 scripts/check-agents-index.py` and `git diff --check`.
- [x] **1.T2** Compare the old headings and section bodies with their destinations and validate new local links.
- [x] **1.T3** Replay CLI routing, terminal fullscreen, draft start, artifact reads, account launch, transcript search and composer sync.

| Check | Result |
| --- | --- |
| Index and failure cases | 17 records, 19 links and 17 tags checked, with failures confirmed for bad paths, anchors, titles and tags. |
| Migration | All 25 bodies found in 12 guides, including seven with link or source-pointer updates, and all 46 new local links resolved. |
| Context size | Root reduced from 790 to 52 lines and from 88,429 to 5,140 bytes. |
| Retrieval | All seven answers stayed reachable, with an estimated 4,282–16,219 tokens of routed context versus 22,108 from the old root at four UTF-8 bytes per token. |

## Files & Phase Impact

| Path | Phase | Change |
| --- | --- | --- |
| `AGENTS.md` | 1 | Keep the project-wide rules and route knowledge and SDLC work. |
| `docs/*.md` | 1 | Reuse existing topic owners and update links that pointed to the old locations. |
| `docs/agent-guide/*.md` | 1 | Hold remaining invariants, the vibekit workflow and index maintenance rules. |
| `scripts/check-agents-index.py` | 1 | Validate records, links, anchors and tag coverage. |

## Implementation Phase 2

- [x] **2.1** Survey maintained docs, source, tests and build workflows at `9082bd73e0f1e648a5e7607ac9877a0e7458e023`.
- [x] **2.2** Write a system map and eight handoff views with revision pins and direct evidence links.
- [x] **2.3** Update task routing, standalone and combined skill guidance, fallback recipes and link validation.
- [x] **2.4** Record manual retrieval and handoff replays against the same source revision.

**Verify phase 2**

- [x] **2.T1** Verify guide links, heading anchors, vocabulary and map-to-view coverage.
- [x] **2.T2** Trace ordinary and misleading or failing handoffs from map to source.
- [x] **2.T3** Compare four or more real questions with and without the refreshed index and record context sizes.

| Check | Result |
| --- | --- |
| Index structure | 21 records, 19 tags, 117 links across the maintained guides and 8 views. |
| Evidence and ownership | Repository source at the pinned revision, with 25 original topic bodies retained and 135 new local links resolved. |
| Root size | 790 lines and 22,227 `o200k_base` tokens originally, 52 lines and 1,194 tokens before the refresh, 56 lines and 1,325 tokens after the refresh. |
| Retrieval | Six manual replays verified on the same source revision. The refreshed guide, matching references, map and view used 2,487–13,639 `o200k_base` tokens per replay. |
| Unmeasured | Independent model runs, model-reported input usage and application test results. |

## Review follow-up

- [x] **3.1** Compare the frozen old and new snapshot using independent Opus 5.5 and Astra audits.
- [x] **3.2** Apply source-backed fixes to rule visibility, stale source references and runtime exceptions.
- [x] **3.3** Check all 25 topic headings, 12 direct destination records, 120 guide links and 19 tags, then verify the complete file archive.

- Reviewed root size is 766 words and 1,300 `o200k_base` tokens versus 746 words and 1,325 tokens before review.
- The 26 reviewed guide files total 40,050 words and 73,456 tokens, down 602 words and 1,058 tokens.
