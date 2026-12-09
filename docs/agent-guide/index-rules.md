# Agent guide index rules

[Agent / Coding Guidelines](../../AGENTS.md#knowledge)

## Record format

| Field | Rule |
| --- | --- |
| Who | Give each owner or process a unique, domain-specific name. |
| Where | Use one repository-relative guide link, with the target title as link text. Add a heading anchor to skip unrelated material. |
| What | Use up to six comma-separated capabilities a reader can recognize. |
| When | Use comma-separated tags from the table below. Every tag must appear on at least two records. |

A shared tag forms a reading set. Add it only when those references answer parts of the same task. Give each rule one owner and link back to the index from the owner guide.

## Tags

| Tag | Match it for |
| --- | --- |
| `accounts` | Adding logins, injecting account environment, probing limits, or switching the session account |
| `agent-guide` | Changing agent guidance, its destinations, or the vibekit workflow |
| `api` | Adding or changing REST routes, CLI routes, mocks, or Rust/TypeScript wire contracts |
| `build` | Building the daemon, sidecar or UI, or configuring the build sandbox |
| `chat-navigation` | Searching, indexing, traversing or loading the Rich Chat transcript |
| `composer` | Editing, syncing or sending composer text, mentions or skill tokens |
| `content-access` | Reading, confining or rendering untrusted file, artifact or LSP content |
| `harness` | Integrating a CLI, resolving a skill, handling ACP, changing channel terminology, or resuming history |
| `investigate` | Tracing an unfamiliar flow across components or finding the code that owns a handoff |
| `pipeline` | Verifying which workflow ran, which revision it checked, or what its result proves |
| `plan` | Scoping or planning a feature, including changes to crate ownership or wiring |
| `preview` | Changing a workspace preview, HTML rendering, the file viewport or its scroll map |
| `release` | Tracing a tagged release, writing release notes or generating tag-pinned screenshots |
| `review-delivery` | Holding, restoring, scheduling or sending review comments |
| `session-start` | Starting a draft, initial send, session account selection or promotion response |
| `status` | Changing lifecycle or PR status, indicators, terminal exit handling or dashboard buckets |
| `terminal` | Mounting terminal panes, opening and closing terminal streams, or delivering terminal input |
| `test` | Running project verification or configuring test environments, guards and seeded data |
| `workspace` | Changing pane hosts, toolbar, dashboard layout or the workspace data those surfaces consume |

## When to edit the index

- Update [Agent / Coding Guidelines](../../AGENTS.md) when a topic gains or loses an owner, a destination moves, the required reading set changes, or a new rule applies to the whole project.
- Update the owner doc for changes to fields, values, symbols, tests, wording or implementation details within a routed topic.
- Update the system or module view when a handoff, contract, default, gate or cleanup rule changes. Refresh the evidence pin after checking the relevant source.

## Fallbacks

| Source | Fallback |
| --- | --- |
| Code index or dependency graph is unavailable | Run the exact-match searches below in the owner paths. |
| Guide or view is stale | Follow the source and its tests. Fix the guide when in scope or flag the stale pointer. |
| Skill command is unavailable | Open its installed `SKILL.md` and follow any confirmations it requires. Vibekit’s entry point is commonly `~/.claude/skills/sdlc/SKILL.md`. |
| Source is inaccessible | Cite the path or exact query and label the result unchecked. |

## Checks

```sh
rg -n -F -m 5 -- '<exact route or literal>' rust/vst-daemon/src rust/vst-routes/src web-ui/src | head -30
rg -n -F -m 5 -- '<exact caller or symbol>' rust/vst-agents/src web-ui/src | head -30
rg -n --hidden -F -m 5 -- '<exact template or workflow name>' .github .vibekit/feature-plans scripts | head -30
rg -n -F -m 5 -g '*.rs' -g '*.test.*' -g '*.spec.*' -- '<exact assertion text>' rust web-ui/src | head -30
rg -n -F -m 5 -- '## <original heading>' docs | head -30
rg -n --hidden -F -m 5 -- 'AGENTS.md#' .github docs rust scripts web-ui | head -30
python3 scripts/check-agents-index.py
git diff --check
```

The checker covers records, tags, anchors and links in the root and `docs/agent-guide/`. Check links in other owners separately and verify plain-text paths and symbols against source. Run any tests that assert edited guide text. When task routing changes, compare at least four real questions on the same source revision and model. Label unmeasured results.
