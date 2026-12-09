# gitlab — doctor forge sibling Warning

## Bugs

| ID | Symptom | Severity |
|----|---------|----------|
| B1 | GitLab checks show red Missing when GitHub auth is green | UX |

## Root cause

- `run_doctor` returned `Error` for unset forge independently; UI maps `error` → Missing (red).
- `feature_ok` already allowed one auth ok, but per-row status stayed `error`.

## Action items

| ID | Fix | Status |
|----|-----|--------|
| A1 | `relax_forge_checks_when_any_auth_ok` after forge checks: sibling `Error` → `Warn` | done |
| A2 | Unit tests in `doctor.rs` | done |
| A3 | PRD R7a | done |