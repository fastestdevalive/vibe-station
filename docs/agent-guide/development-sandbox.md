# Development sandboxes and process safety

[Agent / Coding Guidelines](../../AGENTS.md)

---

## Killing processes you started — by PID only, never by name

**Applies to:** any agent/script that launches a throwaway `vst-daemon`, `vite`, `cargo run`, etc. to test something.

The developer usually has a **real** dev daemon running on the same machine (e.g. the Tauri dev app's
`target/debug/vst-daemon` sidecar). `pkill -f "target/debug/vst-daemon"` matches *every* process whose command
line contains that string, so it kills theirs too. This has happened twice.

### Rules

- **Never** use `pkill`, `killall`, `pkill -f`, or `kill $(pgrep …)` / `kill $(ps … | grep …)` for processes by
  binary name or pattern. Never `lsof -ti :PORT | xargs kill` on a port you didn't verify is yours.
- **Prefer the Docker dev sandbox** (`scripts/dev-sandbox.sh up|down`) for anything that needs a running daemon;
  `down` only touches that sandbox's own containers. If Docker is down, start it or ask — don't silently fall
  back to a native daemon.
- If you must run a daemon natively, capture the PID at launch and kill exactly that PID:

```bash
T=$(mktemp -d)
# Isolated HOME (the data dir is $HOME/.vibe-station) and a port you checked is free:
lsof -i :7198 >/dev/null 2>&1 && { echo "port busy"; exit 1; }
HOME=$T VST_NO_AUTH=1 VST_PORT=7198 ./target/debug/vst-daemon >"$T/daemon.log" 2>&1 &
DAEMON_PID=$!
trap 'kill "$DAEMON_PID" 2>/dev/null; rm -rf "$T"' EXIT   # exactly this PID, nothing else
# ... curl localhost:7198 ...
```

- Before killing, confirm the PID is yours: `ps -p "$DAEMON_PID" -o pid,command` should show your temp `HOME`
  port/binary, not the developer's. After cleanup, check that only *your* port is gone.

### Tests that start a real binary — Docker/CI only, always behind the guard

**Files:** `rust/vst-testkit/src/proc_guard.rs` · `rust/vst-daemon/tests/async_startup.rs` ·
`rust/vst-cli/tests/self_heal.rs` · `scripts/ci-steps.sh` · `scripts/check-native-daemon-tests.sh`

A test that spawned the daemon as a plain `std::process::Child` orphaned it whenever an assert failed first.
Three such debug daemons ran for hours on a dev Mac (2026-11-12), each exec'ing children while Gatekeeper
re-scanned the 147 MB binary: ~1300% CPU.

- **Gate it.** A test that starts `vst-daemon` / `vst daemon run` begins with
  `if !native_daemon_tests_enabled("<name>") { return; }`. `VST_NATIVE_DAEMON_TESTS=1` is set only by
  `scripts/ci-steps.sh` inside the CI container and by `rust-ci.yml`, so `cargo test` and
  `scripts/ci-local.sh --native` on a dev host start no daemon. Don't export it on a dev host; run
  `scripts/ci-local.sh --only rust`.
- **Guard it.** Spawn through `vst_testkit::ChildGuard::spawn` (own process group; `Drop`, also on panic, sends
  the group `SIGTERM` then `SIGKILL` and reaps), never a bare `Command::spawn`. For a daemon the test starts
  indirectly and detached (CLI self-heal), create a `vst_testkit::DaemonHomeGuard` for its temp `HOME` **before**
  anything can spawn, declared after the tempdir. Cleanup at the end of the test body is not cleanup: a failed
  assert skips it.
- **Add it to `scripts/check-native-daemon-tests.sh`** (with its test count) so CI fails if the test silently
  skips instead of running.
- The guards signal the PID/PGID they captured, never a name or port. A process that leaves the group
  (`setsid`, e.g. a tmux server) is out of reach: don't start one from such a test.
- The guards run on unwind only. Killing the test binary itself (Ctrl-C, `timeout`) drops nothing, and a guarded
  child is in its own group so it does not receive that Ctrl-C: the container being thrown away is the backstop.

---

## Docker dev sandboxes — two different tools, don't conflate them

**Files:** `docker-compose.dev.yml` · `scripts/dev-sandbox.sh` · `scripts/dev-entrypoint.sh` · `docker-compose.screenshots.yml` · `Dockerfile.screenshots` · `scripts/demo-seed.sh` · `scripts/seed-file-search-demo.sh`

There are two separate docker setups in this repo. They look similar (both boot a daemon + Vite dev server) but exist for different jobs — picking the wrong one silently gives you the wrong environment instead of erroring.

| | `docker-compose.dev.yml` (via `scripts/dev-sandbox.sh`) | `docker-compose.screenshots.yml` |
|---|---|---|
| Purpose | Interactive dev/testing sandbox | Fixed dataset for `scripts/take-screenshots.ts` |
| Source | Bind-mounted (`web-ui/src`) — hot reload on edit | Baked into the image (`COPY . .`) — rebuild to see changes |
| Seed data | `VST_SEED_MODE=demo` (default, 4 projects / 19 worktrees / 47 sessions, via `scripts/demo-seed.sh`) or `VST_SEED_MODE=file-search` (one lightweight project) | Always the same demo dataset (`scripts/demo-seed.sh`: 4 projects / 19 worktrees / 47 sessions) |
| Auth | `VST_NO_AUTH=1` (requires `insecure-no-auth` feature) — no login screen | Real token login (printed to container logs) |
| Instances | Per-worktree (caller-selected free port 7100–7199 and isolated volumes) | Single, fixed name/port (`vst-screenshots`, `5174`) — not meant to run more than one at a time |

**Network exposure (deliberate):** the dev sandbox publishes its port on all host interfaces so it can be used from other devices, and its daemon runs with `VST_NO_AUTH=1` — anyone who can reach the host on that port gets an unauthenticated UI/API, including terminals and agent sessions (command execution as the container user). Only run it on a trusted network; never on a shared or public one. Origin checks still apply: reach it by IP, `localhost`, or a `*.ts.net` name, or list the exact origin in `VST_ALLOWED_ORIGINS` (a plain hostname like `mybox.local` gets 403 on writes). If you need to lock one down, edit the `ports:` line in `docker-compose.dev.yml` to `127.0.0.1:${VST_SANDBOX_PORT:-5174}:5173` locally.

**In-app browser ports:** `dev-sandbox.sh up` also publishes 50 ports per sandbox for report and dev-proxy listeners (`17000 + (port - 7100) * 50`, e.g. `--port=7134` gives 18700-18749), with the same number on host and container, and passes `VST_BROWSER_PORT_RANGE`. Those listeners are reachable on all host interfaces; each needs its per-target token from non-loopback viewers, but anyone who can reach the unauthenticated UI port can create targets. A plain `docker compose up` publishes no range, so reports and the Browser tab do not work from the host there.

Run `scripts/dev-sandbox.sh up --port=N` or set `VST_SANDBOX_PORT`. The default seed is
`demo`. Use `--seed=file-search` for the lightweight project. The legacy screenshot tool uses the
fixed compose dataset. Follow [Screenshots](../screenshots/README.md#regenerate) for current README captures.

### What to watch for

- **Switching `--seed` mode on an already-seeded volume does NOT cleanly swap datasets — it merges/corrupts them.** The two seed scripts guard themselves independently and asymmetrically, not via a shared "already seeded in mode X" marker: `demo-seed.sh` checks its own `$VST/.seeded` file; `seed-file-search-demo.sh` checks whether `file-search-demo`'s repo dir exists and whether that project is already registered with the daemon. Neither guard knows about the other, so going `file-search` → `demo` on the same worktree-name runs `demo-seed.sh` in full on a volume the daemon already has state for (it `rm -rf`s its own project dirs and overwrites `modes.json`, but doesn't touch the pre-existing `file-search-demo` data or the daemon's already-booted SQLite state — the result is an inconsistent mix, not a clean demo dataset), and going `demo` → `file-search` just registers a 4th project alongside the demo data rather than being a no-op. Use a fresh worktree-name (or `docker volume rm vst-dev-data-<worktree> vst-dev-projects-<worktree>`) whenever you want to actually change an existing sandbox's seed mode.
- **One `dev.Dockerfile` for every host; host binaries only on Linux, only if present.** Every harness (`claude`, `codex`, `opencode`, `cursor-agent`, `agy`, `omp`, `pi`) is installed in `dev.Dockerfile` as a pinned, `TARGETARCH`-aware Linux build (a Mac's binaries are Mach-O → `ENOEXEC ... posix_spawn`, so macOS mounts none). On a Linux host `dev-sandbox.sh` (OS from `uname -s`, `VST_SANDBOX_OS` overrides) generates a compose overlay mounting the host's own `opencode`/`agy`/`codex`/`cursor-agent` under `/opt/host-bins` — only paths that exist, since a missing bind source becomes an empty dir that would shadow the image copy — and `dev-entrypoint.sh` links each into `/usr/local/bin` only if the expected file is there, else the image copy stays. Don't put host-binary mounts in `docker-compose.dev.yml` itself. `claude-acp` / `codex-acp` are the pinned Rust ports (`vendor/rust-acp/pins.toml`, `scripts/build-rust-acp.sh`): `dev-sandbox.sh` fetches the Linux binaries with `--docker` and bind-mounts those that built at `/opt/rust-acp/*` through a generated overlay (a port that cannot be built is skipped with the reason, never mounted as an empty dir). Bump versions/checksums deliberately. Only credentials come from the host (read-only `/seed/*` → `dev-entrypoint.sh`); the sandbox never reads the macOS Keychain. Keychain-held logins therefore need a vendor mechanism instead: **claude** — the long-lived `claude setup-token` token (`~/.config/vibe-station/claude-oauth-token`) is REQUIRED on macOS (`dev-sandbox.sh up` offers, on a TTY, to run `claude setup-token` in the sandbox image and save the pasted token 0600; otherwise it warns and still starts signed out); **cursor-agent** — `CURSOR_API_KEY` (passed through) or a one-time `cursor-agent login` inside; **agy** — a one-time in-sandbox sign-in (it prints a URL, you paste the code back; also needed on Linux, whose login is in Secret Service); **codex** with a keyring store — `codex login --device-auth` inside. codex `auth.json`, opencode `auth.json`, omp and pi are plain files on macOS too and are seeded. In-sandbox logins for codex/opencode/cursor-agent/agy persist in the data volume (`seed_persistent_home` → `~/.vibe-station/cli-home/`), so they survive `up`'s `--force-recreate`; a host credential file, when present, is re-copied on top at each start.
- **`VST_DEV_KEEP_WORKING=1` is dev-sandbox-only and compile-time gated like `insecure-no-auth`.** It exists only in binaries built with the `dev-keep-working` cargo feature (`vst-git`, forwarded by `vst-daemon`/`vst-cli`); `scripts/dev-sandbox.sh` is the only build path that enables it, and `prep-sidecar.sh` + `release.yml` fail if the marker string `DEV-ONLY dev-keep-working feature` is in a release binary. Without the feature the env var is never read (`dev_switch::keep_working()` is a constant `false`). `docker-compose.dev.yml` defaults it ON for the sandbox build; host-side `VST_DEV_KEEP_WORKING=0` restores real boot behaviour. Boot recovery (`vst-git/src/recover.rs::recover_json_session`) normally rewrites every stored json `working` to `idle(json-restart-reconcile)`; with the switch the seeded rows survive boot. Read once (`vst_git::dev_switch::init()` from `run.rs`, warns while active) - never read it anywhere else. No live turn exists behind such a row, so `vst-agents/src/json_agent_session/dev_hold.rs` lifts the meta to `responding` and lists `dev-queue.json` (written by `seed_rich.py`) as queued turns, on BOTH paths: the no-live-session rebuild (`read_session_meta`) and a live session created for the row (`State::dev_held`, set at construction, read-side only, no lifecycle/store write). The hold lasts until a real send, Stop (returns ok, clears it), or abort. The seeded queue rows have synthetic `dev-queued-*` ids: edit/cancel on them return the normal 404 (`not_queued` / turn not found), never a crash.
- **Extra host mounts:** `VST_SANDBOX_EXTRA_MOUNTS="/host/dir:/container/dir[:ro] ..." scripts/dev-sandbox.sh up ...` bind-mounts extra host paths through a generated overlay (existing paths only), e.g. a second CLI login folder to try the accounts UI (`$HOME/.claude-work:/home/vst/.claude-work`); the daemon runs as user `vst` (HOME `/home/vst`). Never put such personal mounts in `docker-compose.dev.yml`.
- **Don't add demo-dataset seeding to `docker-compose.screenshots.yml`'s job description** or vice versa — `screenshots` intentionally has no hot reload and real auth so it matches what `take-screenshots.ts` expects; don't "fix" that to make it more dev-friendly.
