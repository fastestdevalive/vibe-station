# vibekit SDLC

[Agent / Coding Guidelines](../../AGENTS.md#sdlc-processes)

Use vibekit’s `/sdlc` skill to run project SDLC workflows. Load the installed `sdlc/SKILL.md` and the phase guides it names.

| Work | vibekit command |
| --- | --- |
| Start or resume the full workflow | `/sdlc <feature>` |
| Plan and implement a scoped change | `/sdlc plan-implement <feature>` |
| Define a large feature before planning | `/sdlc prd-plan <feature>` |
| Inspect progress or advance a paused feature | `/sdlc status` or `/sdlc continue` |

- Keep the PRD, plan checklist and `.sdlc-state.yaml` together under `.vibekit/feature-plans/<state>/<feature>/`.
- Check the recorded worktree and read the first unchecked checklist item when resuming.
- Use the plan checklist as the source of truth for progress. Follow any pending phase gate in `.sdlc-state.yaml`.
- Record verification in the plan. Follow the [SDLC processes](../../AGENTS.md#sdlc-processes) for the applicable build, test and release guidance.
- If the slash command is unavailable, use the installed vibekit skill directly. See [Agent guide index rules](index-rules.md#fallbacks).

## Standalone skills

The table gives examples. Choose any applicable installed skills and invoke them directly, individually or together. For example, combine `prd` and `planning` when defining and planning a feature. Read each selected skill’s installed `SKILL.md`.

| Skill | When to use it |
| --- | --- |
| `prd` | Define a problem, requirements and scope. |
| `planning` | Write a technical plan and implementation checklist. |
| `coding-agent-guardrails` | Apply file size, code organization, Git and build rules. |
| `coding` | Apply implementation guidance, including error handling, API design and testing. This skill builds on `coding-agent-guardrails`. |
