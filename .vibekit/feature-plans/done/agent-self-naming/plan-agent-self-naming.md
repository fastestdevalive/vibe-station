<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: Agent self-naming

> A spawned agent names its own session (and its worktree when it is the worktree's main agent) once, via `vst agent name "<title>"`. A prompt section tells it to, and that section is present in every harness's system prompt while the name is still a heuristic placeholder.

**Branch:** `tree-classifier-competitors`
**Status:** Done
**Assessment:** [`ASSESSMENT.md`](./ASSESSMENT.md) — competitor survey + direction

**Reference files:**
- Name source enum: `rust/vst-types/src/domain.rs:215-221` (`SessionNameSource`)
- Prompt builder: `rust/vst-agents/src/prompt_builder.rs:52-68` (inputs), `:78` (`build_prompt`), `:147` (`build_direct_prompt`)
- Owner precedent (copy its shape): `rust/vst-daemon/src/draft_text/{mod.rs,routes.rs}`, wired at `rust/vst-daemon/src/server.rs:183,464-465,764,1208`
- Existing session rename (copy broadcast literal): `rust/vst-routes/src/sessions.rs:3029-3072`
- CLI rename precedent: `rust/vst-cli/src/commands/agent/rename.rs`, `rust/vst-cli/src/program.rs:152,383`, `rust/vst-cli/src/main.rs:231-237`

---

## Problem & Concept

- `slugify_prompt` (`rust/vst-git/src/naming.rs:781`) picks words, not meaning. Prompts that share a preamble get identical, meaningless session/worktree names.
- Success: within its first turn, every agent (all 7 harnesses, Terminal and Rich Chat) replaces the placeholder with a short, meaningful title.

## Out of Scope

- Renaming the git branch (`git branch -m`). Deferred phase 2 in `ASSESSMENT.md`.
- Removing or tuning `slugify_prompt`. It stays as the instant placeholder.
- Any web-ui behaviour change beyond the mirrored type.
- Global drafts (`SessionContext::Global`).

## Requirements

| # | Requirement |
|---|-------------|
| 1 | `vst agent name "<title>"` renames `$VST_SESSION` (or `--session=<id>`) through the daemon |
| 2 | The daemon renames only an agent session whose `name_source` is `None` or `auto`; it then sets `name_source = agent` |
| 3 | A `user` or `agent` name is never overwritten: the call returns 200 with `applied:false` and the current name |
| 4 | The worktree is renamed too only when the session `is_main` and the worktree name is `None` or equals the session's pre-rename name |
| 5 | Title cleaned: control chars stripped, whitespace collapsed, wrapping quotes and trailing `.`/`!` removed, capped at 60 chars; empty after cleaning → 400 |
| 6 | Dedupe: a name already used by a sibling (sessions in the same scope / worktrees in the project) gets ` 2`…` 99` |
| 7 | The prompt section is included only when `wants_self_name(session)` is true: `user`/`agent`-named sessions, subagents and restored/reconnected sessions (a native or ACP conversation already exists) never see it |
| 8 | Wire types mirrored in `web-ui/src/api/types.ts` in the same commit |
| 9 | No DB migration: `nameSource` already stores text, and the worktree check is derived (Decision 2) |
| 10 | A spawn job's stale whole-record write-back never reverts a `user`/`agent` name (Decision 8) |

---

## Change Map

```
rust/vst-types/src/
  domain.rs                     ~ Agent variant, keep-name helper
  rest/self_name.rs             + body/result types
  rest/mod.rs                   ~ pub mod self_name
rust/vst-agents/
  assets/agent-self-name.md     + prompt section
  src/prompt_builder.rs         ~ self_name flag, helper
  src/json_agent_chat.rs        ~ pass flag
rust/vst-routes/src/
  sessions.rs                   ~ pass flag, keep name
  projects.rs                   ~ pass flag, keep name
  worktrees.rs                  ~ pass flag, keep name
rust/vst-daemon/src/
  self_name/mod.rs              + SelfNameHandle owner
  self_name/routes.rs           + thin POST handler
  server.rs                     ~ state + route wiring
  lib.rs                        ~ pub mod self_name
rust/vst-cli/src/
  commands/agent/name.rs        + `vst agent name`
  commands/agent/mod.rs         ~ pub mod name
  program.rs                    ~ AgentCommand::Name
  main.rs                       ~ dispatch
web-ui/src/api/types.ts         ~ "agent" + self-name types
```

| Today | After this plan |
|-------|-----------------|
| Session/worktree named by word heuristic only | Heuristic is the placeholder; the agent replaces it in turn 1 |
| No agent-facing naming verb | `vst agent name "<title>"`, idempotent, never clobbers a user name |
| `nameSource` ∈ `auto`/`user` | `nameSource` ∈ `auto`/`user`/`agent` |

---

## Research

- `rust/vst-agents/src/{claude,codex,opencode,cursor,agy,pi,omp}.rs` all deliver `BuiltPrompt.system_prompt` (append-system-prompt / `developer_instructions` / `instructions` / prompt file). One section reaches every harness.
- `rust/vst-routes/src/worktrees.rs:808-816,842-850` and `rust/vst-routes/src/projects.rs:979-986`: the worktree name and the main session name are the same `slugify_prompt(prompt)` value at create.
- `rust/vst-routes/src/sessions.rs:2473-2478`: a draft promoted into a new worktree gets worktree `name: None`.
- `rust/vst-store/src/row_mappers.rs:58-70`: `nameSource` is persisted as TEXT via `parse_name_source`/`name_source_str`; a new variant needs both functions extended, not a migration.
- `rust/vst-routes/src/{worktrees.rs:1038,1067, projects.rs:1303,1332,1401,1425, sessions.rs:2728,3341,3361,6021,6039}`: spawn jobs write back a whole cloned `SessionRecord` (`*s = clone`) after `spawn_session`, which can wait up to 30 s for a chat id (`sessions.rs:~6997`), so a stale placeholder name would overwrite a fresh agent name.
- `rust/vst-routes/src/worktrees.rs:121`: `serialize_worktree` is already `pub`, and `vst-daemon` already depends on `vst-routes`.
- `WorktreeRecord` has ~80 struct-literal sites (src + tests). Adding a field there is costly, which drove Decision 2.

---

## Architecture Diagram

```mermaid
sequenceDiagram
    participant D as Daemon spawn (vst-routes / vst-agents)
    participant A as Agent (any harness)
    participant C as vst CLI
    participant O as SelfNameHandle (vst-daemon)
    participant S as StoreHandle
    participant B as Broadcaster
    D->>D: build_prompt(self_name = wants_self_name(session))
    D->>A: system prompt + agent-self-name.md section
    A->>C: vst agent name "Fix draft tab badge"
    C->>O: POST /api/sessions/:id/self-name {name}
    O->>S: find_session → mutate_project (session + maybe worktree, one write)
    O->>B: SessionUpdated{name} (+ WorktreeUpdated)
    O-->>C: 200 SelfNameResult
```

---

## Design Details

### System Boundaries

| Boundary | Fields + types | Errors | Source of truth |
|----------|----------------|--------|-----------------|
| CLI ↔ Daemon | `POST /api/sessions/:id/self-name` — see API Contracts | `400 empty_name`, `400 not_agent`, `404 not_found`, `500 internal` | Daemon store |
| Daemon ↔ Store | `SessionRecord.name`, `.name_source`; `WorktreeRecord.name` — via `StoreHandle::mutate_project` | `StoreError` → 500 | `vst-store` |
| Daemon → Clients (WS) | existing `ServerEvent::SessionUpdated{name}` + `ServerEvent::WorktreeUpdated{worktree}` — unchanged shapes | — | Daemon |
| Daemon ↔ Agent | Prompt asset text (Decision 4) + `vst agent name` exit code 0 on applied or skipped | non-zero only on transport/4xx/5xx | — |

### Critical User Journeys (CUJs)

#### CUJ 1 — New worktree, agent names itself

```
User creates a worktree with prompt "We are working on vibe-station. Please fix the Draft badge on tabs…"
  → Worktree + main session named by slugify_prompt (placeholder, nameSource=auto)
  → Agent reads the self-name section, inspects code
  → Agent runs: vst agent name "Fix tab draft badge"
  → Session name AND worktree name become "Fix tab draft badge", nameSource=agent
  → Sidebar updates live via SessionUpdated / WorktreeUpdated
```

- **Error path:** daemon unreachable → CLI exits non-zero; the agent continues; the placeholder stays.
- **Edge case:** two worktrees from prompts sharing a preamble → distinct agent titles; an identical title gets ` 2`.

#### CUJ 2 — User already named it

```
User creates a session with an explicit name (nameSource=user), or renames it before the agent runs
  → wants_self_name=false → prompt section absent
  → If the agent calls vst agent name anyway → 200 {applied:false, reason:"user_named", name:<user name>}
  → Name unchanged
```

#### CUJ 3 — Subagent / sibling / second call

```
Subagent (parent_session_id set) → wants_self_name=false → no prompt section (parent's --prompt already describes it)
The endpoint does not reject subagents (only the prompt excludes them). A non-main agent runs vst agent name "Review naming PR"
  → Only that session is renamed; the worktree is untouched
Agent calls vst agent name again → 200 {applied:false, reason:"already_named"}
```

#### CUJ 4 — Rename lands during the spawn window

```
Agent runs vst agent name while the daemon's spawn job is still waiting for the chat id
  → Spawn job finishes and writes back its stale SessionRecord clone
  → overwrite_preserving_explicit_name keeps the agent's name + nameSource=agent (Decision 8)
```

### Data Model

| Entity | Field | Type | Constraints | Notes |
|--------|-------|------|-------------|-------|
| `SessionRecord` | `name_source` | `Option<SessionNameSource>` | `auto`\|`user`\|`agent`\|null | new variant `Agent` → stored TEXT `"agent"` |
| `WorktreeRecord` | `name` | `Option<String>` | ≤60 chars | unchanged field; newly written by the owner |

- **Migration:** N. `nameSource` is already TEXT; an older daemon reading `"agent"` gets `None` from `parse_name_source` (tolerant).

### API Contracts

```
POST /api/sessions/:id/self-name
  Request:  { name: string }                         // SelfNameBody
  Response: 200 {                                     // SelfNameResult (camelCase)
              ok: true,
              applied: boolean,                       // false ⇒ nothing changed
              name: string | null,                    // session name after the call
              worktreeName: string | null,            // set only when the worktree was renamed by THIS call
              reason?: "already_named" | "user_named" // present iff applied=false
            }
  Errors:   400 { error, code:"empty_name" }  — title empty after cleaning
            400 { error, code:"not_agent" }   — session type is not Agent
            404 { error, code:"not_found" }   — unknown id or a global draft
            500 { error, code:"internal" }
```

```rust
// rust/vst-types/src/rest/self_name.rs
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SelfNameBody { pub name: String }

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelfNameSkip { AlreadyNamed, UserNamed }

#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfNameResult {
    pub ok: bool,
    pub applied: bool,
    pub name: Option<String>,
    pub worktree_name: Option<String>,
    pub reason: Option<SelfNameSkip>,
}
```

```ts
// web-ui/src/api/types.ts
nameSource?: "auto" | "user" | "agent" | null;   // Session (line ~342)
export interface SelfNameBody { name: string }
export interface SelfNameResult {
  ok: boolean; applied: boolean; name: string | null; worktreeName: string | null;
  reason?: "already_named" | "user_named";
}
```

### Key Decisions

#### Decision 1: Owner lives in `vst-daemon/src/self_name/`, not `vst-routes`

- **Decision:** a `SelfNameHandle { store: StoreHandle, broadcaster: Broadcaster }` owns validation, dedupe, the store write and the broadcast; `routes.rs` only parses and serialises.
- **Rationale:** AGENTS.md says don't grow `vst-routes` (`sessions.rs` is >8k lines); `draft_text` is the precedent.
- **Where:** `rust/vst-daemon/src/self_name/mod.rs`, `routes.rs`; wiring `rust/vst-daemon/src/server.rs` (field beside `draft_text` at `:183`, construct beside `:464`, state literal `:764`, `.merge(crate::self_name::routes::routes())` beside `:1208`).

#### Decision 2: Worktree "still auto-named" is derived, no new column

- **Decision:** rename the worktree iff `session.is_main && (wt.name.is_none() || wt.name == session.name /* pre-rename */)`.
- **Rationale:** a user worktree rename makes the names differ; an explicit name at create sets the session to `user`, which already blocks. A new column would touch ~80 literals — see Research.
- **Where:** `rust/vst-daemon/src/self_name/mod.rs` (`apply` fn).

```rust
// One mutate_project call so the session and worktree change atomically.
// Guards run INSIDE the closure on the fresh record (no TOCTOU vs a concurrent user rename).
// Indices, not overlapping &mut borrows; a skip aborts the write via a sentinel error.
let outcome: Arc<Mutex<Option<Outcome>>> = Arc::default();
let out = outcome.clone();
let res = store.mutate_project(&project_id, move |p| {
    // 1. locate: (wt_idx: Option<usize>, s_idx: usize) in p.worktrees[i].sessions or p.direct_sessions
    // 2. read-only checks on the located session:
    //    type != Agent           -> *out = Some(Outcome::NotAgent),            return Err(StoreError::Mutation(SKIP.into()))
    //    name_source == User     -> *out = Some(Outcome::Skip(UserNamed, name)),    return Err(..SKIP..)
    //    name_source == Agent    -> *out = Some(Outcome::Skip(AlreadyNamed, name)), return Err(..SKIP..)
    // 3. collect sibling session names (same scope, excluding self) and other worktree names (shared borrows)
    // 4. before = session.name.clone(); rename_wt = is_main && wt.is_some_and(|w| w.name.is_none() || w.name == before)  // mind the parens
    // 5. mutate: session.name = dedupe(title, siblings); session.name_source = Some(Agent);
    //    if rename_wt { p.worktrees[i].name = Some(dedupe(title, other_wts)) }
    // 6. *out = Some(Outcome::Applied{ name, worktree_name }); Ok(p.clone())
});
// Err(StoreError::Mutation(m)) with m == SKIP -> read `outcome`; other Err -> Internal
```

#### Decision 3: Prompt gating via `wants_self_name` + a `self_name: bool` input field

- **Decision:** add `pub self_name: bool` to `BuildPromptInput` and `BuildDirectPromptInput`; when true, append `include_str!("../assets/agent-self-name.md")` after the mode instructions (before project rules L3).
- **Rationale:** one helper decides and every spawn site passes it; user/agent-named sessions and subagents get a prompt without the section.
- **Where:** `rust/vst-agents/src/prompt_builder.rs`; callers (11, all of them — re-check with `grep -rn 'build_prompt(\|build_direct_prompt(' rust --include='*.rs'`): `rust/vst-agents/src/json_agent_chat.rs:208,217` (`ctx.session`), `rust/vst-routes/src/worktrees.rs:993` (`main_session`), `rust/vst-routes/src/projects.rs:1258,1360` (session in scope), `rust/vst-routes/src/sessions.rs:1711,1741,3518,3542,5655,5662` (`opts.session` / `session`).

```rust
/// True when the agent should be told to name itself: an Agent session
/// whose name is still a placeholder (heuristic or "Agent N").
pub fn wants_self_name(s: &SessionRecord) -> bool {
    s.r#type == SessionType::Agent
        && s.parent_session_id.is_none() // subagents: the parent's --prompt already names them
        && !matches!(s.name_source, Some(SessionNameSource::User | SessionNameSource::Agent))
}
```

#### Decision 4: Prompt section text (exact)

- **Where:** `rust/vst-agents/assets/agent-self-name.md`

```markdown

## Name this session

Your session has a placeholder name taken from the first words of its prompt. Once you understand the task, before your first edit, run this exactly once:

    vst agent name "<3-6 word title>"

- Name what is being done ("Fix tab draft badge", "Add agent self-naming"), not the prompt's opening words.
- Plain words in title case: no quotes, emoji, ids or trailing punctuation.
- Don't run it again and don't mention it to the user. If it fails, ignore it and carry on.
```

#### Decision 5: Title cleaning + dedupe in the owner

- **Decision:** `clean_title(raw) -> Option<String>`:
  - strip chars where `char::is_control()` plus bidi/zero-width (`\u{200B}-\u{200F}`, `\u{202A}-\u{202E}`, `\u{2066}-\u{2069}`, `\u{FEFF}`)
  - collapse whitespace runs to one space
  - trim, then strip one pair of wrapping `"`/`'`/`` ` ``
  - trim trailing `.`/`!`, then cap at 60 chars (char count)
  - `None` if empty
- **Dedupe:** `dedupe(title, taken: &[String])` returns `title` if not taken (case-insensitive), else the first free `"{title} {n}"` for n in 2..=99, keeping the result ≤60 chars by truncating the base. Siblings are the other sessions in the same scope (that worktree's `sessions`, or `direct_sessions`) and the other worktrees of the project.
- **Where:** `rust/vst-daemon/src/self_name/mod.rs` (private fns, unit-tested in-module).

#### Decision 6: `nameSource` text round-trip

- **Where:** `rust/vst-store/src/row_mappers.rs:58-70`: add `"agent" => Some(SessionNameSource::Agent)` and `SessionNameSource::Agent => "agent"`.
- No exhaustive `match` on `SessionNameSource` exists today. The `!= Some(User)` checks at `rust/vst-routes/src/sessions.rs:2138,2202` only run on drafting sessions, so they stay as they are; `web-ui/src/api/mock.ts` needs no change.

#### Decision 7: CLI verb `vst agent name`

- **Decision:** `vst agent name <title> [--session=<id>]`; session defaults to `crate::env::get_vst_session()`; missing → error `"No session: pass --session=<id> or run inside a vst agent (VST_SESSION)"`, exit 1.
- Output: applied → `success("Named: <name>")`, plus ` · worktree: <wt>` when `worktreeName` is set; skipped → `success("Already named: <name> (unchanged)")`, exit 0; 404 → exit 2; other errors → exit 1.
- Path is root-relative `"/sessions/{encoded}/self-name"` (`api_path` adds `/api`; never hand-prefix). Use the client's POST helper (`daemon_post` or the equivalent in `rust/vst-cli/src/client.rs`), and copy the percent-encoding from `rename.rs:36-47`.
- **Where:** `rust/vst-cli/src/commands/agent/name.rs`, `commands/agent/mod.rs`, `program.rs` (`AgentCommand::Name { args }` + `Some("name") =>` beside `:383`, plus the agent help/usage text beside `rename`), `main.rs` (dispatch beside `:231`).

#### Decision 8: Stale spawn write-backs keep an explicit (user/agent) name

- **Decision:** add `SessionRecord::overwrite_preserving_explicit_name(&mut self, src: SessionRecord)`: if `matches!(self.name_source, Some(User | Agent))`, save `name`/`name_source`, assign `*self = src`, then restore both; otherwise a plain `*self = src`. Call it at all 11 write-back sites listed in Research instead of `*s = <clone>`.
- **Rationale:** a user or agent name set during the spawn's await must survive. None of the 11 write-back flows (spawn, resume, channel toggle, draft start) changes the name on purpose, and this also fixes the existing user-rename-during-spawn loss.
- **Where:** `rust/vst-types/src/domain.rs` (`impl SessionRecord`); call sites in Research.

```rust
impl SessionRecord {
    /// Replace this record with `src` (a spawn job's clone taken before the
    /// spawn awaited), but keep a name the agent set meanwhile via
    /// `vst agent name` or the user set meanwhile — the clone still carries the placeholder.
    pub fn overwrite_preserving_explicit_name(&mut self, src: SessionRecord) {
        let kept = matches!(self.name_source, Some(SessionNameSource::User | SessionNameSource::Agent))
            .then(|| (self.name.take(), self.name_source));
        *self = src;
        if let Some((name, source)) = kept {
            self.name = name;
            self.name_source = source;
        }
    }
}
```

### Deviations

- **Deviation 2.1:** Requirement 9 ("no DB migration") missed the SQLite `CHECK` on `sessions.nameSource` (`rust/vst-store/src/schema.rs:59`), which only allowed `'auto'`/`'user'` — every write of `name_source = Agent` failed with `CHECK constraint failed`. Phase 1 widened only `parse_name_source`/`name_source_str`. Fixed in `vst-store/src/schema.rs`: the `CREATE TABLE sessions` CHECK now includes `'agent'`, plus a one-time, idempotent `widen_sessions_name_source_check` rebuild for older databases (rows kept, indexes recreated), guarded by a new `vst-store/tests/schema.rs` test. Orchestrator follow-up: the rebuild now derives the new DDL from the table's own stored `CREATE` SQL (only the CHECK text widened) and uses SQLite's create-new → copy → drop-old → rename order, so there's no second hand-written schema copy to drift.
- **Deviation 2.2:** The plan's verify command `cargo clippy -p vst-daemon --tests -- -D warnings` cannot pass on this repo: `-D warnings` promotes every pedantic warning in path dependencies (e.g. 84 in `vst-types`) to an error, which is exactly the failure mode `rust/scripts/rust-gate.sh`'s "Gotcha #12" exists to prevent. Ran the gate's own deny set instead (`-D clippy::correctness -D clippy::suspicious -D clippy::complexity -D clippy::perf`) for `vst-daemon` + `vst-store` `--all-targets`: green.
- **Deviation 2.3:** 2.T2(j) constructs a `SessionRoutes` (inert handles, as `vst-routes/tests/sessions_group_a.rs` does) in `self_name_handle.rs` so the regression exercises the real `vst_routes::sessions::SessionRoutes::rename_session`, not a hand-rolled mutation.
- **Deviation 3.1:** The human line is a pure `pub fn self_name_line(&SelfNameResult) -> String` in `name.rs`, printed by `run_agent_name` via `success(...)`. 3.T2's "prints `Named:` on applied" asserts that line directly: a Rust integration test cannot read the test binary's captured stdout, and capturing it via pipes would fork/redirect process output in a test.
- **Deviation 3.2:** `parse_agent_name_options` accepts `--session <id>` (space-separated) in addition to the plan's `--session=<id>`, matching every other vst-cli flag parser (`--file`, `--mode`, …); the `--session=<id>` form is unchanged.
- **Deviation R1.1:** self-name section moved after L3 and reworded to fire on every task (verify-fix round 1, R1V-01/02). Both builders now append it as the LAST block of the system prompt (`"\n\n"` + the section, so it never glues onto an AGENTS.md without a trailing newline); both assets now say "before any other tool call and before you reply" and cover plain questions and read-only work instead of "before your first edit". `SelfName::Off` output is unchanged.
- **Deviation R2.1:** both assets forbid reusing or reordering the branch / placeholder words (round 2: a question-only worktree agent named its worktree by reshuffling its branch slug).
- **Deviation R2.2:** a worktree's main agent names its session `Main` by default, its role when the task says more agents will join (user request). `SelfName::MainSession` (`assets/agent-self-name-main.md`) carries this for a main agent whose worktree is already named, so every main agent gets it; the dashboard cards now show `worktreeLabel(wt)` (custom name first) since the session label alone no longer describes the work.
- **Supersedes:** Decisions 3/4 and Risk 2 still say "before L3" / "before your first edit"; R1.1 replaces both.

---

## Risks / Open Questions

| # | Question | Notes |
|---|----------|-------|
| 1 | **Harness compliance varies?** | Measured by the verification CUJ; fallback = placeholder stays (today's behaviour) |
| 2 | **Agent names before understanding the task?** | Superseded by R1.1: name as the first action on every task |
| 3 | **Older daemon reads `"agent"`?** | `parse_name_source` returns `None` → shown as placeholder-class; harmless |
| 4 | **Reset/start-fresh with a new prompt** (`sessions.rs:~4055` sets `auto`)? | The worktree keeps its old name, so Decision 2's equality fails and only the session is renamed. Accepted |
| 5 | **New CLI + old daemon?** | The `/api` fallback serves SPA HTML; the CLI reports a parse error and exits 1. Accepted |

---

## Implementation Phases

- Throttle every cargo run: `nice -n 10 env CARGO_BUILD_JOBS=4 RUST_TEST_THREADS=4 cargo …` from `rust/`. Never touch the user's Tauri dev app, `~/.vibe-station`, or other sandboxes; never `pkill`.
- Each implementer: do only its phase, mark items `[x]` here, record any deviation under `## Key Decisions` as "Deviation N.x: …", do NOT commit, do NOT edit `.sdlc-state.yaml`.

---

### Phase 1 — Types + prompt section

- [x] **1.1** `rust/vst-types/src/domain.rs:218-221`: add `Agent` to `SessionNameSource`; update its doc comment to "auto = heuristic, user = explicit rename, agent = set by the agent via `vst agent name`"
- [x] **1.2** Create `rust/vst-types/src/rest/self_name.rs` (types exactly as API Contracts); add `pub mod self_name;` in `rust/vst-types/src/rest/mod.rs`
- [x] **1.3** `rust/vst-store/src/row_mappers.rs:58-70`: `"agent"` round-trip (Decision 6); fix any non-exhaustive `match` the compiler reports
- [x] **1.4** Create `rust/vst-agents/assets/agent-self-name.md` with the exact text of Decision 4
- [x] **1.5** `rust/vst-agents/src/prompt_builder.rs`: `const SELF_NAME_MD`, `pub fn wants_self_name`, `self_name: bool` on both input structs, and append the section after Mode Instructions in both builders when true (Decision 3)
- [x] **1.6** Pass `self_name: wants_self_name(&<session>)` at every caller listed in Decision 3, plus the struct literals in `rust/vst-agents/tests/prompt_builder.rs` (pass `false` unless a test asserts the section)
- [x] **1.7** `web-ui/src/api/types.ts`: `"agent"` in `nameSource` (~line 342) and the `SelfNameBody`/`SelfNameResult` interfaces
- [x] **1.8** Add `SessionRecord::overwrite_preserving_explicit_name` (Decision 8) and replace `*s = <clone>` with `s.overwrite_preserving_explicit_name(<clone>)` at all 11 sites in Research (re-find with `grep -nE '\*s = [a-z_]+(\.clone\(\))?;' rust/vst-routes/src/{worktrees,projects,sessions}.rs`)

**Verify phase 1:**
- [x] **1.T1** Unit — `rust/vst-agents/tests/prompt_builder.rs`: new tests `self_name_section_present_when_flag_true` / `self_name_section_absent_when_flag_false` assert `system_prompt.contains("vst agent name")` for `build_prompt` and `build_direct_prompt`
- [x] **1.T2** Unit — same file: `wants_self_name` true for Agent+`None`, Agent+`Auto`; false for `User`, `Agent` name sources, for `SessionType::Terminal`, and for a session with `parent_session_id: Some(..)`
- [x] **1.T3** Unit — `rust/vst-store/tests/row_mappers.rs`: a session with `name_source: Some(Agent)` round-trips through `session_to_row`/`row_to_session`
- [x] **1.T4** Unit — `rust/vst-types` (in-module `#[cfg(test)]` beside the helper): `overwrite_preserving_explicit_name` keeps the name when the target is `Agent` or `User`, and takes `src`'s name when the target is `Auto`/`None`
- [x] **1.T5** Commands, each green (`cd rust`, prefix `nice -n 10 env CARGO_BUILD_JOBS=4 RUST_TEST_THREADS=4`):
  - `cargo test -p vst-types --lib`
  - `cargo test -p vst-store --test row_mappers`
  - `cargo test -p vst-agents --test prompt_builder`
  - `cargo check --workspace --tests`
- [x] **1.T6** `cd web-ui && npx tsc --noEmit -p .` green

---

### Phase 2 — Daemon owner + route

- [x] **2.1** No vst-routes change: for `WorktreeUpdated` use `serde_json::to_value(vst_routes::worktrees::serialize_worktree(&project_id, wt)).ok().and_then(|v| v.as_object().cloned()).unwrap_or_default()` (`rust/vst-routes/src/worktrees.rs:121`)
- [x] **2.2** Create `rust/vst-daemon/src/self_name/mod.rs`: `SelfNameHandle::new(store, broadcaster)`, `pub async fn self_name(&self, session_id, raw) -> Result<SelfNameResult, SelfNameError>`, `SelfNameError { NotFound, NotAgent, EmptyName, Internal(String) }`, `clean_title`, `dedupe`; implement Decisions 2 and 5 exactly (index-based closure, sentinel-error skip so a skip writes nothing); on applied, broadcast `ServerEvent::SessionUpdated` (copy the all-`None` literal from `rust/vst-routes/src/sessions.rs:3052-3067`, with `name: Some(new)`) and, if the worktree was renamed, `ServerEvent::WorktreeUpdated { worktree: <map from 2.1> }`; log ids only (`tracing::info!(session_id, applied)`), never the title
- [x] **2.3** Create `rust/vst-daemon/src/self_name/routes.rs`: `routes() -> Router<AppState>` with `.route("/sessions/:id/self-name", post(handler))`; map errors as in API Contracts with body `json!({"error": msg, "code": code})`. Do NOT reuse draft_text's `error` helper: it emits `{code, message}`, and the CLI reads `error` (`rust/vst-cli/src/client.rs:~133`)
- [x] **2.4** Wire in `rust/vst-daemon/src/server.rs` (Decision 1) and add `pub mod self_name;` in `rust/vst-daemon/src/lib.rs` beside `pub mod draft_text;` (line ~13)
- [x] **2.5** Make sure no existing route conflicts on `/sessions/:id/self-name` (`grep -n '"/sessions/:id' rust/vst-daemon/src/server.rs`)

**Verify phase 2:**
- [x] **2.T1** Unit (in `self_name/mod.rs` `#[cfg(test)]`): `clean_title` handles quotes, control/bidi chars, trailing `.`, 80-char input → 60, whitespace-only → `None`; `dedupe` returns base, then `"X 2"`, and is case-insensitive
- [x] **2.T2** Integration — new `rust/vst-daemon/tests/self_name_handle.rs` (build store + broadcaster like `rust/vst-daemon/tests/draft_text_handle.rs`): (a) main session `auto` + worktree name == session name → both renamed, `name_source=Agent`, both events broadcast; (b) second call → `applied:false, reason:AlreadyNamed`, unchanged; (c) `User` session → `UserNamed`; (d) non-main session, including one whose name == the worktree name → only the session is renamed, worktree untouched; (e) worktree name differs from the session name (user-renamed worktree) → worktree untouched; (f) worktree name `None` → renamed; (g) Terminal session → `NotAgent`; unknown id → `NotFound`; (h) direct session (no worktree) → session renamed, `worktreeName` null; (i) after a self-name, a stale-clone write-back through `mutate_project` + `overwrite_preserving_explicit_name` keeps the agent name; (j) regression: `vst_routes` `rename_session` after an agent name sets `User` and wins
- [x] **2.T3** HTTP — new `rust/vst-daemon/tests/self_name_http.rs` (mount like `rust/vst-daemon/tests/draft_text_http.rs`, under `/api`): 200 JSON shape (camelCase `worktreeName`), 400 `empty_name`, 404 `not_found`; each error body has both `error` and `code`
- [x] **2.T4** Commands, each green (`cd rust`, prefix `nice -n 10 env CARGO_BUILD_JOBS=4 RUST_TEST_THREADS=4`):
  - `cargo test -p vst-daemon --lib self_name`
  - `cargo test -p vst-daemon --test self_name_handle`
  - `cargo test -p vst-daemon --test self_name_http`
  - `cargo clippy -p vst-daemon --tests -- -D warnings` (see Deviation 2.2: ran the repo gate's deny set instead)

---

### Phase 3 — CLI verb

- [x] **3.1** Create `rust/vst-cli/src/commands/agent/name.rs`: `parse_agent_name_options(args) -> Result<AgentNameOptions{session: Option<String>, name: String}, String>` (title = all positional args joined by a space; `--session=<id>`; unknown flag → error; no title → `"Usage: vst agent name <title> [--session=<id>]"`) and `run_agent_name(opts)` per Decision 7
- [x] **3.2** Register: `pub mod name;` in `commands/agent/mod.rs`; `AgentCommand::Name { args }` + `Some("name")` parse in `program.rs`; dispatch in `main.rs`; add `name <title>` to the agent subcommand help/usage text next to `rename`
- [x] **3.3** `skill/SKILL.md` § "Inspect" CLI block (~line 38): one line, ``vst agent name "<title>"   # name your own session (once)``

**Verify phase 3:**
- [x] **3.T1** Unit (in `name.rs` `#[cfg(test)]`): parse a multi-word title; `--session=abc`; missing title → usage error; unknown flag → error
- [x] **3.T2** Contract — new `rust/vst-cli/tests/agent_name_contract.rs` (mock server like `rust/vst-cli/tests/session_mode_contract.rs`, route mounted at `/api/sessions/:id/self-name`): asserts POST body `{"name":"Fix tab badge"}`, prints `Named:` on applied, exit 0 on `applied:false`
- [x] **3.T3** Regression — existing `rust/vst-cli` rename tests still pass (`vst agent rename` path untouched)
- [x] **3.T4** Commands, each green (`cd rust`, prefix `nice -n 10 env CARGO_BUILD_JOBS=4 RUST_TEST_THREADS=4`):
  - `cargo test -p vst-cli --lib`
  - `cargo test -p vst-cli --test agent_name_contract`
  - `cargo test -p vst-cli --test top_level_commands_contract`
  - `cargo clippy -p vst-cli --all-targets -- -D clippy::correctness -D clippy::suspicious -D clippy::complexity -D clippy::perf` (the repo gate's deny set, `rust/scripts/rust-gate.sh`)
  - `cargo fmt --all -- --check`

---

## Files & Phase Impact

| File | Status | Phase | Change |
|------|--------|-------|--------|
| `rust/vst-types/src/domain.rs` | Modified | 1 | `Agent` variant + `overwrite_preserving_explicit_name` |
| `rust/vst-types/src/rest/self_name.rs` | New | 1 | wire types |
| `rust/vst-types/src/rest/mod.rs` | Modified | 1 | module export |
| `rust/vst-store/src/row_mappers.rs` | Modified | 1 | `"agent"` round-trip |
| `rust/vst-store/tests/row_mappers.rs` | Modified | 1 | round-trip test |
| `rust/vst-agents/assets/agent-self-name.md` | New | 1 | prompt section |
| `rust/vst-agents/src/prompt_builder.rs` | Modified | 1 | flag + helper + append |
| `rust/vst-agents/src/json_agent_chat.rs` | Modified | 1 | pass flag ×2 |
| `rust/vst-agents/tests/prompt_builder.rs` | Modified | 1 | literals + new tests |
| `rust/vst-routes/src/sessions.rs` | Modified | 1 | pass flag ×6, keep-name ×5 |
| `rust/vst-routes/src/projects.rs` | Modified | 1 | pass flag ×2, keep-name ×4 |
| `rust/vst-routes/src/worktrees.rs` | Modified | 1 | pass flag ×1, keep-name ×2 |
| `web-ui/src/api/types.ts` | Modified | 1 | mirrored types |
| `rust/vst-daemon/src/self_name/mod.rs` | New | 2 | owner + unit tests |
| `rust/vst-daemon/src/self_name/routes.rs` | New | 2 | thin handler |
| `rust/vst-daemon/src/server.rs` | Modified | 2 | state + route wiring |
| `rust/vst-daemon/src/lib.rs` | Modified | 2 | `pub mod self_name` |
| `rust/vst-daemon/tests/self_name_handle.rs` | New | 2 | owner integration tests |
| `rust/vst-daemon/tests/self_name_http.rs` | New | 2 | HTTP tests |
| `rust/vst-cli/src/commands/agent/name.rs` | New | 3 | CLI verb + unit tests |
| `rust/vst-cli/src/commands/agent/mod.rs` | Modified | 3 | module export |
| `rust/vst-cli/src/program.rs` | Modified | 3 | parse + help |
| `rust/vst-cli/src/main.rs` | Modified | 3 | dispatch |
| `rust/vst-cli/tests/agent_name_contract.rs` | New | 3 | contract test |
| `skill/SKILL.md` | Modified | 3 | CLI reference line |
| `docs/STATUS-INDICATORS.md` | Unchanged | — | no status change |

---

## Final review fixes (Opus, after verification)

- Rebuild refuses inside a caller's transaction (`is_autocommit` guard) and surfaces `sqlite_master` read errors (`.optional()?`); real-DDL tests for FK/cascade/CHECK survival and the in-transaction refusal (`vst-store/tests/schema.rs`).
- `SessionNameSource::is_explicit()` is the one "never overwrite" rule (domain helper, prompt gate).
- `wants_self_name` also requires a fresh session (`agent_chat_id`/`acp_session_id` unset): a restored or reconnected mid-task agent is never prompted to rename itself or its worktree.
- `ServerEvent::session_renamed` replaces the hand-copied `SessionUpdated` literal (self-name + `rename_session`); the CLI reuses `send_message::encode_component`.
- Source-scan guard `vst-routes/tests/write_back_guard.rs` forbids plain `*s = clone;` write-backs.


---

## Follow-up: separate agent and worktree self-naming

- **Change:** `vst agent name` now renames the session ONLY. The worktree has its own verb, `vst worktree name "<goal>"` → `POST /api/worktrees/:id/self-name {name, sessionId}`, same owner (`SelfNameHandle::self_name_worktree`), same `clean_title` + dedupe against the project's other worktrees.
- **Guards (inside `mutate_project`):** worktree exists (404) → caller is one of its sessions (else 200 `not_main`) → caller is an agent (400 `not_agent`) → caller `is_main` (else 200 `not_main`) → `WorktreeRecord::name_state()` is `Auto` (else 200 `user_named` / `already_named`).
- **Supersedes Decision 2.** The derived rule (`wt.name == session.name`) breaks once the session is named first (Prompt A order), and cannot tell `user_named` from `already_named`. Now persisted: `WorktreeRecord.name_source: Option<SessionNameSource>` (`#[serde(default)]`, nullable `worktrees.nameSource` column via `add_column_if_missing`, no migration). Writers: create (`auto` heuristic / `user` explicit), `PATCH /worktrees/:id/rename` (`user`, always wins), worktree self-name (`agent`).
- **Legacy rows (`nameSource` NULL):** `name_state()` derives: no name → auto; name == main session's name with session `auto`/unset → auto; with session `agent` → already named (old combined rename); anything else → user (safe side). The main session's own `vst agent name` freezes that derived state into `nameSource` in the same write, so the session rename cannot flip a legacy worktree to `user` before its `vst worktree name` runs.
- **Prompt:** `SelfName::{Off, Session, SessionAndWorktree}` via `resolve_self_name(session, worktree.is_auto_named())`; assets `agent-self-name.md` (session only) and `agent-self-name-worktree.md` (both verbs). Direct sessions pass `false`.
- **Wire:** `SelfNameResult.worktreeName` removed (always null now; an older CLI reads a missing `Option` as `None`). New `WorktreeSelfNameBody`/`WorktreeSelfNameResult` mirrored in `web-ui/src/api/types.ts`. The UI-facing `Worktree` projection does not carry `nameSource`.
