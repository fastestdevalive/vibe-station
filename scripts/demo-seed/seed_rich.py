#!/usr/bin/env python3
"""seed_rich.py - structured, pre-boot seed of the demo dataset (Rich Chat scenes).

Called by scripts/demo-seed.sh BEFORE the daemon starts. It writes, with the
Python stdlib only:

  * $VST/vibe-station.db   projects / worktrees / sessions / scheduled_messages
                           (the daemon's own `ensure_schema` is idempotent, so it
                           adds every column and table this script does not create),
                           plus `manifest_migrations` rows with status 'ok' so the
                           boot-time legacy `manifest.json` import skips these ids;
  * <session data dir>/messages.jsonl
                           one `NormalizedEvent` JSON object per line. The daemon
                           imports it into the session's `messages.db` the first
                           time the transcript is opened (`migrate_jsonl_into_db`,
                           which also feeds the search/outline indexes), so plan
                           rows, tool diffs and the rest are ordinary stored rows;
  * every worktree / session-data directory the rows point at.

Nothing here talks to a provider, and no session is ever started: Rich Chat
(`channel = 'json'`) sessions are skipped by the 1 s lifecycle poller, BUT the daemon's
boot recovery (`rust/vst-git/src/recover.rs::recover_json_session`) rewrites every stored
json `working` to `idle(json-restart-reconcile)` before serving. A seeded `working` row therefore
stays `working` only in a `dev-keep-working` build run with VST_DEV_KEEP_WORKING=1 (the dev sandbox);
otherwise it is idle by the time anyone sees it.

NOTE: the store DDL below is copied by hand from vst-store; a schema change can break this seed silently.

Times are written relative to the moment of seeding (`--now` overrides for tests).
The scene table is in the demo-seed.sh header; the scene numbers below match the
"Demo scenes" board (board 7).
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

PROVIDER = "claude"
MODEL = "claude-sonnet-4-5"
CONTEXT_WINDOW = 200_000
MODE_CLAUDE = "mode-claude-001"
MODE_CURSOR = "mode-cursor-001"

# --------------------------------------------------------------------------- time


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


# ------------------------------------------------------------------- transcripts


def P(content: str, status: str = "pending", priority: str | None = None) -> dict:
    e = {"content": content, "status": status}
    if priority:
        e["priority"] = priority
    return e


def plan_text(entries: list[dict]) -> str:
    done = sum(1 for e in entries if e["status"] in ("completed", "cancelled"))
    return f"Plan updated · {done} of {len(entries)}"


class Chat:
    """Builds one session's `messages.jsonl`. Timestamps advance 12 s per row."""

    def __init__(self, sid: str, start: datetime, provider: str = PROVIDER, chat_id: str | None = None):
        self.sid = sid
        self.t = start
        self.provider = provider
        self.rows: list[dict] = []
        self.n = 0
        self.turn_n = 0
        self.turn: str | None = None
        self.tool_n = 0
        self.tokens = 0
        self.add("session_init", model=MODEL, agentChatId=chat_id or f"chat-{sid}")

    # -- plumbing
    def add(self, kind: str, **kw) -> dict:
        self.n += 1
        self.t += timedelta(seconds=12)
        row = {
            "id": f"{self.sid}-e{self.n:04d}",
            "sessionId": self.sid,
            "ts": iso(self.t),
            "provider": self.provider,
            "kind": kind,
        }
        if self.turn and kind != "session_init":
            row["turnId"] = self.turn
        row.update(kw)
        self.rows.append(row)
        return row

    def gap(self, **delta) -> None:
        self.t += timedelta(**delta)

    # -- turns
    def user(self, text: str, **kw) -> None:
        self.turn_n += 1
        self.turn = f"{self.sid}-t{self.turn_n}"
        self.add("user", role="user", text=text, **kw)

    def think(self, text: str) -> None:
        self.add("thinking", role="assistant", text=text)

    def say(self, text: str) -> None:
        self.add("text", role="assistant", text=text)

    def plan(self, entries: list[dict], *, subagent_of: str | None = None) -> None:
        extra = {"parentToolUseId": subagent_of} if subagent_of else {}
        self.add("plan", planEntries=entries, text=plan_text(entries) if entries else None, **extra)

    def tool(
        self,
        name: str,
        kind: str,
        tool_input: dict,
        result: str | None = None,
        *,
        status: str = "completed",
        diffs: list[dict] | None = None,
        locations: list[dict] | None = None,
        error: bool = False,
    ) -> None:
        self.tool_n += 1
        tid = f"{self.sid}-tc{self.tool_n}"
        self.add("tool_use", toolName=name, toolId=tid, toolInput=tool_input, toolKind=kind,
                 toolStatus="in_progress" if status == "in_progress" else "pending",
                 **({"toolLocations": locations} if locations else {}))
        if status == "in_progress":
            return
        res: dict = {}
        if result is not None or error:
            res["toolResult"] = {"content": result or "", **({"isError": True} if error else {})}
        if diffs:
            res["toolDiffs"] = diffs
        self.add("tool_result", toolId=tid, toolStatus=status, toolKind=kind, **res)

    def end(self, tokens: int = 14_000) -> None:
        """Close the turn: usage + result rows (status bar + turn boundary)."""
        self.tokens += tokens
        self.add("usage", usage={
            "inputTokens": self.tokens - 1200, "outputTokens": 1200, "cacheReadTokens": 0,
            "cacheCreateTokens": 0, "totalTokens": self.tokens,
            "contextWindow": CONTEXT_WINDOW, "model": MODEL})
        self.add("result")

    def brk(self, kind: str, carry: str, from_mode: str, to_mode: str, **kw) -> None:
        self.turn = None
        self.add("session_break", breakKind=kind, carryOver=carry, fromMode=from_mode, toMode=to_mode,
                 fromProvider=kw.get("from_provider", PROVIDER), toProvider=kw.get("to_provider", PROVIDER))

    def write(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            for r in self.rows:
                f.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")


# ----------------------------------------------------------------- shared content

WIDE_ECHO = (
    'echo "the quick brown fox jumps over the lazy dog 0123456789 | the quick brown fox jumps over the lazy dog '
    '0123456789 | the quick brown fox jumps over the lazy dog 0123456789 | the quick brown fox jumps over the lazy '
    'dog 0123456789 | THE END OF A VERY LONG LINE THAT MUST NOT WIDEN THE CHAT COLUMN"'
)

TABLE_10_COL = (
    "| route | method | auth | limit | window | burst | key | status | p50 ms | p99 ms |\n"
    "|---|---|---|---|---|---|---|---|---|---|\n"
    "| /auth/login | POST | none | 10 | 60s | 3 | ip | 429 on exceed | 18 | 62 |\n"
    "| /auth/refresh | POST | refresh | 30 | 60s | 5 | user | 429 on exceed | 9 | 31 |\n"
    "| /users/me | GET | bearer | 120 | 60s | 20 | user | 429 on exceed | 6 | 22 |\n"
    "| /users | GET | admin | 60 | 60s | 10 | user | 429 on exceed | 14 | 51 |\n"
    "| /webhooks | POST | signed | 600 | 60s | 100 | ip | 429 on exceed | 4 | 17 |\n"
    "| /health | GET | none | none | - | - | - | never | 1 | 3 |\n"
)

LIMITER_OLD = """const buckets = new Map<string, { count: number; reset: number }>();
const WINDOW_MS = 60_000;
const MAX = Number(process.env.RATE_LIMIT_MAX ?? 100);

export async function rateLimiter(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const key = req.ip;
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || bucket.reset < now) {
    buckets.set(key, { count: 1, reset: now + WINDOW_MS });
    return;
  }
  bucket.count += 1;
  if (bucket.count > MAX) {
    return reply.status(429).send({ error: "Too many requests" });
  }
}
"""


def long_diff_pair(prefix: str, n: int) -> tuple[str, str]:
    """A >24-line replacement hunk (forces the 'Show N more lines' fold)."""
    old = "\n".join(f"  legacy_{prefix}_{i}();" for i in range(n))
    new = "\n".join(f"  next_{prefix}_{i}({i}, {{ retries: 3 }});" for i in range(n))
    return old, new


def multi_hunk_diffs(path: str) -> list[dict]:
    """Three separate hunks of ONE file in ONE tool call (trimmed, with line starts)."""
    return [
        {"path": path, "oldText": 'import type { FastifyRequest, FastifyReply } from "fastify";',
         "newText": 'import type { FastifyRequest, FastifyReply } from "fastify";\nimport { LRUCache } from "lru-cache";',
         "oldStart": 1, "newStart": 1},
        {"path": path, "oldText": "const buckets = new Map<string, { count: number; reset: number }>();\nconst WINDOW_MS = 60_000;",
         "newText": "const buckets = new LRUCache<string, { count: number; reset: number }>({ max: 10_000 });\nconst WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW ?? 60) * 1000;",
         "oldStart": 3, "newStart": 4},
        {"path": path, "oldText": '    return reply.status(429).send({ error: "Too many requests" });',
         "newText": '    reply.header("Retry-After", Math.ceil((bucket.reset - now) / 1000));\n    return reply.status(429).send({ error: "Too many requests" });',
         "oldStart": 17, "newStart": 18},
    ]


# ------------------------------------------------------------------ session model


class Seed:
    def __init__(self, vst: Path, projects: Path, now: datetime):
        self.vst = vst
        self.projects = projects
        self.now = now
        self.db = sqlite3.connect(str(vst / "vibe-station.db"))
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript(DDL)
        for table, col, ddl in EXTRA_COLUMNS:
            have = [r[1] for r in self.db.execute(f"PRAGMA table_info({table})")]
            if col not in have:
                self.db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")
        self.sort_order: dict[str, int] = {}
        self.sessions: dict[str, dict] = {}
        self.worktrees: dict[str, dict] = {}
        self.chats: dict[str, Chat] = {}

    def ago(self, **kw) -> datetime:
        return self.now - timedelta(**kw)

    # -- structure
    def project(self, pid: str, prefix: str, created: str) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO projects (id, absolutePath, prefix, isGit, defaultBranch, createdAt, hidden,"
            " directSessionSeq, nextWorktreeNum) VALUES (?,?,?,?,?,?,0,0,1)",
            (pid, str(self.projects / pid), prefix, 1, "main", created))
        self.db.execute(
            "INSERT OR REPLACE INTO manifest_migrations (projectId, migratedAt, status, error) VALUES (?,?, 'ok', NULL)",
            (pid, iso(self.now)))

    def worktree(self, pid: str, wid: str, branch: str, base_sha: str, created_ago: dict, order: int) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO worktrees (id, projectId, name, branch, baseBranch, baseSha, createdAt, pinnedAt,"
            " sortOrder, terminalSeq, agentSeq, branchIsPlaceholder) VALUES (?,?,NULL,?, 'main', ?, ?, NULL, ?, 0, 0, 0)",
            (wid, pid, branch, head_sha(self.projects, pid), iso(self.ago(**created_ago)), order))
        self.worktrees[wid] = {"project": pid, "agents": 0}
        (self.vst / "projects" / pid / "worktrees" / wid).mkdir(parents=True, exist_ok=True)
        (self.vst / "projects" / pid / "session-data" / wid).mkdir(parents=True, exist_ok=True)

    def session(
        self,
        sid: str,
        wid: str | None,
        pid: str,
        *,
        name: str,
        state: str = "idle",
        main: bool = False,
        channel: str = "json",
        mode: str = MODE_CLAUDE,
        parent: str | None = None,
        archived: bool = False,
        superseded_by: str | None = None,
        summary: str | None = None,
        carry: str | None = None,
        since: dict | None = None,
        reason: str | None = None,
        prompt: str | None = None,
        chat: Chat | None = None,
    ) -> None:
        order = self.sort_order.get(wid or pid, 0)
        self.sort_order[wid or pid] = order + 1
        last = iso(self.ago(**(since or {"minutes": 5})))
        tmux = channel == "tmux"
        self.db.execute(
            "INSERT OR REPLACE INTO sessions (id, worktreeId, projectId, isMain, sortOrder, type, modeId, name, nameSource,"
            " tmuxName, useTmux, channel, state, reason, lastTransitionAt, transcriptKind, agentChatId, initialPrompt,"
            " archivedAt, handoffSummary, spawnedFrom, supersededBy, lastActivityAt, handoffCarryOver)"
            " VALUES (?,?,?,?,?, 'agent', ?,?, 'auto', ?,?,?,?,?,?, ?,?,?, ?,?,?,?,?,?)",
            (sid, wid, pid, 1 if main else 0, order, mode, name, f"vr-{sid}", 1 if tmux else 0, channel, state, reason,
             last, None if tmux else "vst-json", f"chat-{sid}" if not tmux else None, prompt,
             last if archived else None, summary, parent, superseded_by, last, carry))
        if wid:
            self.worktrees[wid]["agents"] += 1
        self.sessions[sid] = {"wid": wid, "pid": pid}
        if chat is not None:
            self.write_chat(sid, chat)

    def session_dir(self, sid: str) -> Path:
        s = self.sessions[sid]
        base = self.vst / "projects" / s["pid"]
        return base / "session-data" / s["wid"] / sid if s["wid"] else base / "sessions" / sid

    def write_chat(self, sid: str, chat: Chat) -> None:
        d = self.session_dir(sid)
        chat.write(d / "messages.jsonl")

    def dev_queue(self, sid: str, messages: list[str]) -> None:
        """Queued (not yet running) messages for a seeded `working` session. The queue is in-memory in a live
        session, so this drops `dev-queue.json` beside messages.jsonl; the daemon lists it in the session meta
        ONLY when VST_DEV_KEEP_WORKING=1 (vst-agents json_agent_session/dev_hold.rs). Harmless otherwise."""
        d = self.session_dir(sid)
        d.mkdir(parents=True, exist_ok=True)
        (d / "dev-queue.json").write_text(json.dumps(messages))

    def scheduled(self, sid: str, message: str, in_hours: float, idx: int) -> None:
        fire = iso(self.now + timedelta(hours=in_hours))
        self.db.execute(
            "INSERT OR REPLACE INTO scheduled_messages (id, sessionId, message, attachments, fireAt, createdAt, updatedAt,"
            " status, channel, origin) VALUES (?,?,?,NULL,?,?,?, 'pending', 'json', 'schedule')",
            (f"sched-{sid}-{idx}", sid, message, fire, iso(self.now), iso(self.now)))

    def finish(self) -> None:
        for wid, w in self.worktrees.items():
            self.db.execute("UPDATE worktrees SET agentSeq = ? WHERE id = ?", (w["agents"], wid))
        for pid, n in self.db.execute("SELECT projectId, COUNT(*) FROM worktrees GROUP BY projectId").fetchall():
            self.db.execute("UPDATE projects SET nextWorktreeNum = ? WHERE id = ?", (n + 1, pid))
        self.db.commit()
        self.db.close()


DDL = """
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, absolutePath TEXT NOT NULL, prefix TEXT NOT NULL, isGit INTEGER NOT NULL,
  defaultBranch TEXT, createdAt TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0,
  directSessionSeq INTEGER NOT NULL DEFAULT 0, nextWorktreeNum INTEGER NOT NULL DEFAULT 1, lspEnabled INTEGER);
CREATE TABLE IF NOT EXISTS worktrees (
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT,
  branch TEXT NOT NULL, baseBranch TEXT, baseSha TEXT, createdAt TEXT NOT NULL, pinnedAt TEXT, hiddenAt TEXT,
  sortOrder REAL NOT NULL, terminalSeq INTEGER NOT NULL DEFAULT 0, agentSeq INTEGER NOT NULL DEFAULT 0,
  branchIsPlaceholder INTEGER NOT NULL DEFAULT 0, lspEnabled INTEGER);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, worktreeId TEXT REFERENCES worktrees(id) ON DELETE CASCADE,
  projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  isMain INTEGER NOT NULL DEFAULT 0 CHECK (isMain = 0 OR worktreeId IS NOT NULL), sortOrder REAL NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('agent','terminal')), modeId TEXT, name TEXT,
  nameSource TEXT CHECK (nameSource IN ('auto','user') OR nameSource IS NULL), tmuxName TEXT NOT NULL,
  useTmux INTEGER NOT NULL, channel TEXT, state TEXT NOT NULL, reason TEXT, lastTransitionAt TEXT NOT NULL,
  transcriptKind TEXT, transcriptPath TEXT, agentChatId TEXT, modelOverride TEXT, pinnedAt TEXT,
  initialPrompt TEXT, archivedAt TEXT, handoffSummary TEXT, accountId TEXT);
CREATE TABLE IF NOT EXISTS manifest_migrations (
  projectId TEXT PRIMARY KEY, migratedAt TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('ok','failed')), error TEXT);
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, message TEXT NOT NULL, attachments TEXT, fireAt TEXT NOT NULL,
  createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','cancelled','failed')),
  sentAt TEXT, sentTurnId TEXT, failureReason TEXT, claimedAt TEXT);
"""

# Columns the daemon adds with `add_column_if_missing` (rust/vst-store/src/schema.rs); mirrored for the ones we write.
EXTRA_COLUMNS = [
    ("sessions", "spawnedFrom", "TEXT"), ("sessions", "supersededBy", "TEXT"), ("sessions", "lastActivityAt", "TEXT"),
    ("sessions", "handoffCarryOver", "TEXT"),
    ("scheduled_messages", "channel", "TEXT"), ("scheduled_messages", "deliveryPhase", "TEXT"),
    ("scheduled_messages", "failureKind", "TEXT"), ("scheduled_messages", "commentsSnapshot", "TEXT"),
    ("scheduled_messages", "origin", "TEXT"),
]

# ------------------------------------------------------------------------ stories


def filler(sid: str, s: Seed, topic: str, files: list[str], *, ago: dict, provider: str = PROVIDER) -> Chat:
    """A short, finished two-step exchange for sessions that are not a scene of their own."""
    c = Chat(sid, s.ago(**ago), provider)
    c.user(f"{topic}. Keep the change small and add a test.")
    c.think("Look at how the surrounding code is structured before changing anything.")
    c.tool("Read", "read", {"file_path": files[0]}, "(file contents elided)", locations=[{"path": files[0], "line": 1}])
    c.tool("Edit", "edit", {"file_path": files[-1]}, "ok", diffs=[{
        "path": files[-1], "oldText": "export const enabled = false;", "newText": "export const enabled = true;"}],
        locations=[{"path": files[-1], "line": 1}])
    c.say(f"Done: {topic.lower()}. I changed `{os.path.basename(files[-1])}` and kept the public surface the same.")
    c.end(9_000)
    return c


def story_chat_images(s: Seed, sid: str) -> Chat:
    """Images in an assistant reply: repo-relative, registered outside file, unregistered, missing, data:, table.

    The two /tmp/chat-img files are created by hand after boot (the daemon must be up to register one):
    docker exec <c> sh -c 'mkdir -p /tmp/chat-img && cp $WT/assets/logo.png /tmp/chat-img/registered.png && cp ... loose.png'
    then `vst artifact add /tmp/chat-img/registered.png` with VST_SPAWN_TOKEN=ldoc-1-m (see docs/CHAT-IMAGES.md).
    """
    c = filler(sid, s, "Show image previews in the docs", ["/docs/images/README.md", "/docs/index.md"], ago={"hours": 8})
    c.gap(seconds=30)
    c.user("Show me the screenshots you took.")
    tiny = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADq"
            "eqXTcAAAAASUVORK5CYII=")
    c.say(
        "Here they are.\n\n"
        "Repo file: ![Logo](assets/logo.png)\n\n"
        "Registered outside the repo: ![Probe](/tmp/chat-img/registered.png)\n\n"
        "Not registered: ![Loose](/tmp/chat-img/loose.png)\n\n"
        "Missing: ![Gone](shots/missing.png)\n\n"
        f"Inline data: ![Dot]({tiny})\n\n"
        "File URL: ![Local](file:///tmp/a.png)\n\n"
        "| Before | After |\n|---|---|\n"
        "| ![Before](screenshots/hero.png) | ![After](docs/images/overview.png) |\n"
    )
    c.end(9_000)
    return c


def story_rate_limiting(s: Seed, sid: str) -> Chat:
    """Scene 1: working, plan 3 of 7 with one running step, wide content, long diff, multi-hunk edit."""
    path = "/src/middleware/rateLimiter.ts"
    c = Chat(sid, s.ago(minutes=48))
    c.user("Add per-route rate limiting to the API: a sliding window keyed by user (falling back to IP), "
           "configurable per route, with Retry-After on 429s.")
    c.think("Plan: read the current limiter, design the key function, then thread route config through, add tests.")
    plan0 = [
        P("Read the current rateLimiter middleware", "in_progress", "high"),
        P("Design the key function (user, then IP)", priority="high"),
        P("Make the window and limit configurable per route", priority="medium"),
        P("Add Retry-After and 429 body", priority="medium"),
        P("Wire the limiter into /auth and /users", priority="medium"),
        P("Write unit tests for the limiter", priority="low"),
        P("Document the env vars in README", priority="low"),
    ]
    c.plan(plan0)
    c.tool("Read", "read", {"file_path": path}, LIMITER_OLD, locations=[{"path": path, "line": 1}])
    c.say("The current limiter keeps one `Map` per process, keyed by IP only, and never evicts. Here is the target "
          "behaviour per route:\n\n" + TABLE_10_COL + "\nI will check the terminal width handling next.")
    c.tool("Bash", "execute", {"command": WIDE_ECHO}, WIDE_ECHO.split('"')[1])
    plan1 = [dict(e) for e in plan0]
    plan1[0]["status"] = "completed"
    plan1[1]["status"] = "completed"
    plan1[2]["status"] = "completed"
    plan1[3]["status"] = "in_progress"
    c.plan(plan1)
    c.tool("Edit", "edit", {"file_path": path}, "ok", diffs=multi_hunk_diffs(path), locations=[{"path": path, "line": 1}])
    old, new = long_diff_pair("route", 36)
    c.tool("Edit", "edit", {"file_path": "/src/routes/auth.ts"}, "ok", diffs=[{
        "path": "/src/routes/auth.ts", "oldText": old, "newText": new, "oldStart": 22, "newStart": 22}],
        locations=[{"path": "/src/routes/auth.ts", "line": 22}])
    c.say("Limiter keys and windows are done; adding `Retry-After` and the 429 body now.")
    c.tool("Bash", "execute", {"command": "pnpm test -- rateLimiter"}, status="in_progress")
    return c


def story_auth_middleware(s: Seed, sid: str) -> Chat:
    """Scene 2: working, plan with NO running step ('Next'), two priorities."""
    c = Chat(sid, s.ago(minutes=40))
    c.user("Add JWT bearer auth middleware and a requireRole guard.")
    c.think("Write the middleware first, then the role guard, then the admin route and tests.")
    c.plan([
        P("Write authMiddleware (verify + attach req.user)", "completed", "high"),
        P("Add requireRole preHandler", "completed", "high"),
        P("Add /admin/users route behind admin role", priority="medium"),
        P("Cover 401 / 403 paths in tests", priority="medium"),
        P("Update README route table", priority="medium"),
    ])
    c.tool("Write", "edit", {"file_path": "/src/middleware/authMiddleware.ts"}, "ok", diffs=[{
        "path": "/src/middleware/authMiddleware.ts", "newText": "export async function authMiddleware() {}\n"}])
    c.say("Middleware and role guard are in. Thinking about how the admin route should paginate before I write it.")
    return c


def story_db_pool(s: Seed, sid: str) -> Chat:
    """Scene 3: working, all 5 steps done, turn not over."""
    c = Chat(sid, s.ago(minutes=55))
    c.user("The pool leaks connections under load. Find it, fix it, and prove it with a test.")
    c.plan([
        P("Reproduce the leak with a load script", "completed"),
        P("Find the unreleased client", "completed"),
        P("Release in a finally block", "completed"),
        P("Add a regression test", "completed"),
        P("Run the full suite", "completed"),
    ])
    c.tool("Bash", "execute", {"command": "pnpm test"}, "Tests: 48 passed", status="completed")
    c.say("All five steps are done. Writing the summary of what I changed")
    return c


def story_dataviz(s: Seed, sid: str) -> Chat:
    """Scene 4: idle, plan 7 of 7, turn over."""
    c = Chat(sid, s.ago(hours=2))
    c.user("Build the revenue chart component with a tooltip and a legend.")
    c.plan([P(t, "completed") for t in [
        "Pick a chart library", "Scaffold <RevenueChart />", "Bind data and axes", "Add the tooltip",
        "Add the legend", "Write stories", "Check light/dark contrast"]])
    c.tool("Write", "edit", {"file_path": "/src/charts/RevenueChart.tsx"}, "ok", diffs=[{
        "path": "/src/charts/RevenueChart.tsx", "newText": "export function RevenueChart() { return null; }\n"}])
    c.say("The chart is finished and all seven steps are complete.")
    c.end(21_000)
    return c


def story_search(s: Seed, sid: str) -> Chat:
    """Scene 5: needs you, stopped at step 4 of 7, one step left running."""
    c = Chat(sid, s.ago(hours=1, minutes=10))
    c.user("Add search to the dashboard: a debounced input, server-side filtering, and highlighted matches.")
    c.plan([
        P("Add the search input with a 250 ms debounce", "completed"),
        P("Add the /api/search endpoint", "completed"),
        P("Wire results into the table", "completed"),
        P("Highlight matches in the results", "in_progress"),
        P("Add keyboard navigation", "pending"),
        P("Empty and error states", "pending"),
        P("Tests", "pending"),
    ])
    c.say("I need a decision before highlighting: should matches use the browser's `<mark>` element, or the design "
          "system's `Highlight` component (which does not support partial words)?")
    return c


def story_export_6(s: Seed, sid: str) -> Chat:
    """Scene 6: working; plan 3 of 7 is from the turn BEFORE, no plan update in this turn."""
    c = Chat(sid, s.ago(hours=3))
    c.user("Start the export pipeline: CSV first, then PDF.")
    c.plan([
        P("Define the export job schema", "completed"),
        P("CSV writer", "completed"),
        P("Stream large exports", "completed"),
        P("PDF writer", "pending"),
        P("Download endpoint", "pending"),
        P("Progress UI", "pending"),
        P("Tests", "pending"),
    ])
    c.say("CSV export is done and streams large result sets.")
    c.end(18_000)
    c.gap(minutes=30)
    c.user("Nice. Now do the PDF writer, but only if the bundle stays under 200 KB.")
    c.think("Measure the bundle impact of the two candidate PDF libraries before choosing.")
    c.tool("Bash", "execute", {"command": "pnpm dlx size-limit --json"}, status="in_progress")
    return c


def story_deps_7(s: Seed, sid: str) -> Chat:
    """Scene 7: idle; plan 3 of 7, and ONE of the user's turns ended since the last plan update."""
    c = Chat(sid, s.ago(hours=5))
    c.user("Upgrade the runtime dependencies in groups, starting with the build tools.")
    c.plan([
        P("Audit outdated packages", "completed"),
        P("Bump the build tools", "completed"),
        P("Bump test runners", "completed"),
        P("Bump UI libraries", "pending"),
        P("Bump the data layer", "pending"),
        P("Regenerate the lockfile", "pending"),
        P("Run the full suite", "pending"),
    ])
    c.say("Build tools and test runners are bumped.")
    c.end(16_000)
    c.gap(minutes=45)
    c.user("Actually, can you also pin vite to the 5.x line?")
    c.tool("Edit", "edit", {"file_path": "/package.json"}, "ok", diffs=[{
        "path": "/package.json", "oldText": '"vite": "^6.0.0"', "newText": '"vite": "~5.4.11"', "oldStart": 18, "newStart": 18}])
    c.say("Pinned vite to ~5.4.11. I did not touch the rest of the list.")
    c.end(4_000)
    return c


def story_tooltip_8(s: Seed, sid: str) -> Chat:
    """Scene 8: idle; 25 steps, 18 done, one very long step (fold, scroll, clamp)."""
    steps = [P(f"Fix tooltip case {i}: {x}", "completed") for i, x in enumerate([
        "clipped by overflow hidden", "wrong z-index under modals", "flips off-screen on resize", "arrow misaligned",
        "stays open after blur", "focus ring missing", "no delay on touch", "wrong role", "aria-describedby missing",
        "RTL placement", "scroll parent not tracked", "portal target missing", "animation janks", "long text wraps badly",
        "hover bridge gap", "escape does not close", "double mount in strict mode", "stale anchor after unmount"], 1)]
    long_step = ("Rewrite the tooltip positioning engine so that it measures the anchor, the viewport and every scroll "
                 "container up the tree exactly once per frame, caches the results per anchor, invalidates them on "
                 "resize, scroll, font load and layout shift, and falls back to a static placement when the anchor is "
                 "detached or hidden, while keeping the public API (placement, offset, delay, interactive) unchanged "
                 "and documenting every edge case with a story and a test that fails without the fix.")
    steps.append(P(long_step, "in_progress"))
    steps += [P(f"Fix tooltip case {i}: {x}") for i, x in enumerate([
        "touch long-press", "pointer capture", "hidden anchor", "print styles", "reduced motion", "dark theme contrast"], 20)]
    c = Chat(sid, s.ago(hours=4))
    c.user("Go through every tooltip bug in the tracker and fix them all.")
    c.plan(steps)
    c.say("Eighteen cases are fixed; the positioning rewrite is the big one and I stopped before it.")
    c.end(30_000)
    return c


def story_plan_8_old(s: Seed, sid: str) -> Chat:
    """Extra scene (board 'Plan 8 by time'): idle, plan 3 of 7 that is 25 hours old."""
    c = Chat(sid, s.ago(hours=25, minutes=20))
    c.user("Split the component library into core and extras packages.")
    c.plan([
        P("Inventory the exports", "completed"),
        P("Create the core package", "completed"),
        P("Move the primitives", "completed"),
        P("Create the extras package", "pending"),
        P("Move the composites", "pending"),
        P("Update imports", "pending"),
        P("Publish dry run", "pending"),
    ])
    c.say("Primitives are moved. Stopping here for review.")
    c.end(12_000)
    return c


def story_parent(s: Seed, sid: str, topic: str, *, plan: list[dict] | None = None, ago: dict, working: bool = True) -> Chat:
    c = Chat(sid, s.ago(**ago))
    c.user(topic)
    c.think("This splits cleanly: hand independent pieces to subagents and review what comes back.")
    if plan:
        c.plan(plan)
    c.tool("Bash", "execute", {"command": "vst session create --parent $VST_SESSION_ID --prompt '...'"},
           "created subagent sessions", locations=None)
    if working:
        c.say("Subagents are running; I will integrate their results as they land.")
        c.tool("Bash", "execute", {"command": "vst agent wait --any"}, status="in_progress")
    else:
        c.say("All subagents reported back.")
        c.end(15_000)
    return c


def story_direct_edits(s: Seed, sid: str) -> Chat:
    """Scene 14: direct session, done; edit blocks: new, deleted, renamed, failed (+ a multi-hunk edit)."""
    c = Chat(sid, s.ago(hours=6))
    c.user("Tidy the docs folder: add a glossary, delete the obsolete changelog draft, rename the intro, and fix the "
           "nav config.")
    c.think("Four independent file operations; the nav file is read-only in this checkout, so expect one failure.")
    c.tool("Write", "edit", {"file_path": "/docs/glossary.md"}, "ok", diffs=[{
        "path": "/docs/glossary.md",
        "newText": "# Glossary\n\n- **Worktree** - an isolated checkout of one branch.\n- **Session** - one agent conversation.\n- **Rich Chat** - the structured chat channel.\n"}],
        locations=[{"path": "/docs/glossary.md", "line": 1}])
    c.tool("Delete", "delete", {"file_path": "/docs/changelog-draft.md"}, "ok", diffs=[{
        "path": "/docs/changelog-draft.md", "oldText": "# Draft\n\nTODO: write the changelog.\n", "newText": ""}],
        locations=[{"path": "/docs/changelog-draft.md"}])
    c.tool("Move", "move", {"from": "/docs/intro.md", "to": "/docs/getting-started.md"}, "ok", diffs=[{
        "path": "/docs/getting-started.md", "oldText": "# Intro\n", "newText": "# Getting started\n"}],
        locations=[{"path": "/docs/intro.md"}])
    c.tool("Edit", "edit", {"file_path": "/docs/nav.json"}, "EACCES: permission denied, open '/docs/nav.json'",
           status="failed", error=True, locations=[{"path": "/docs/nav.json", "line": 1}])
    c.tool("Edit", "edit", {"file_path": "/docs/index.md"}, "ok", diffs=[
        {"path": "/docs/index.md", "oldText": "# Luminary", "newText": "# Luminary Docs", "oldStart": 1, "newStart": 1},
        {"path": "/docs/index.md", "oldText": "See the intro.", "newText": "See [Getting started](getting-started.md).",
         "oldStart": 14, "newStart": 14}],
        locations=[{"path": "/docs/index.md", "line": 1}])
    c.say("Three of four operations succeeded; `docs/nav.json` could not be written (permission denied), so the nav "
          "entry for the glossary still needs adding by hand.")
    c.end(11_000)
    return c


# --------------------------------------------------------------------------- main


def head_sha(projects: Path, pid: str) -> str:
    try:
        return subprocess.run(["git", "-C", str(projects / pid), "rev-parse", "HEAD"], capture_output=True, text=True,
                              check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "0" * 40


def build(s: Seed) -> None:
    sha = ""  # worktree() resolves each project's real HEAD
    for pid, prefix in [("northstar-api", "napi"), ("atlas-dashboard", "atls"), ("forge-cli", "frge"), ("luminary-docs", "ldoc")]:
        s.project(pid, prefix, "2025-05-01T09:00:00.000Z")

    # ===== northstar-api ======================================================
    n = "northstar-api"
    s.worktree(n, "napi-1", "feat/auth-middleware", sha, {"days": 2}, 0)
    s.worktree(n, "napi-2", "feat/rate-limiting", sha, {"days": 2}, 1)
    s.worktree(n, "napi-3", "fix/db-connection-pool", sha, {"days": 2}, 2)
    s.worktree(n, "napi-4", "feat/webhooks", sha, {"days": 3}, 3)
    s.worktree(n, "napi-5", "chore/bump", sha, {"days": 1}, 4)

    # Scene 2 (+ two extra Rich Chat siblings so the worktree keeps its multi-tab look)
    s.session("napi-1-m", "napi-1", n, name="Auth middleware", state="working", main=True, since={"minutes": 3},
              chat=story_auth_middleware(s, "napi-1-m"))
    s.session("napi-1-a1", "napi-1", n, name="Review the auth diff", state="idle", since={"minutes": 40},
              mode=MODE_CURSOR, chat=filler("napi-1-a1", s, "Review the auth middleware diff for gaps",
                                            ["/src/middleware/authMiddleware.ts", "/src/routes/users.ts"],
                                            ago={"hours": 1}, provider="cursor"))
    s.session("napi-1-a2", "napi-1", n, name="Admin route tests", state="working", since={"minutes": 1},
              chat=filler("napi-1-a2", s, "Write tests for the admin route",
                          ["/src/routes/admin.ts", "/tests/admin.test.ts"], ago={"minutes": 30}))
    # Scene 1
    s.session("napi-2-m", "napi-2", n, name="Rate limiting", state="working", main=True, since={"seconds": 40},
              chat=story_rate_limiting(s, "napi-2-m"))
    s.dev_queue("napi-2-m", ["Also add a Retry-After header to 429 responses.",
                             "Then document the new limits in the README, with a table of per-route defaults."])
    # Cross-links (loop 3): napi-1-m is the parent of one subagent in ANOTHER worktree (napi-3, same project)
    # and one in ANOTHER project as a direct (no worktree) agent, so cross-worktree / cross-project taps are real.
    s.session("napi-1-x1", "napi-3", n, name="Audit pool config for the auth service", state="working", parent="napi-1-m",
              since={"minutes": 2}, chat=filler("napi-1-x1", s, "Audit the DB pool config the auth middleware depends on",
                                                ["/src/db/pool.ts", "/src/middleware/authMiddleware.ts"], ago={"minutes": 20}))
    s.session("ldoc-d2", None, "luminary-docs", name="Document the auth headers (docs project)", state="waiting_for_human",
              parent="napi-1-m", since={"minutes": 6},
              chat=filler("ldoc-d2", s, "Document the auth middleware headers for the public docs",
                          ["/docs/api/auth.md", "/docs/index.md"], ago={"minutes": 30}))
    # Scene 3
    s.session("napi-3-m", "napi-3", n, name="Fix connection pool leak", state="working", main=True, since={"minutes": 1},
              chat=story_db_pool(s, "napi-3-m"))
    s.session("napi-4-m", "napi-4", n, name="Webhook delivery", state="done", main=True, since={"hours": 3},
              chat=filler("napi-4-m", s, "Add signed webhook delivery with retries",
                          ["/src/webhooks/deliver.ts", "/src/webhooks/sign.ts"], ago={"hours": 5}))
    # Scene 15 (queued rows are runtime state - see the report; pending scheduled sends are seeded instead)
    c15 = Chat("napi-5-m", s.ago(minutes=25))
    c15.user("Bump all patch versions and run the suite after each group.")
    c15.plan([P("Group 1: runtime deps", "in_progress"), P("Group 2: dev deps"), P("Group 3: types")])
    c15.tool("Bash", "execute", {"command": "pnpm update --latest --filter ./packages/core"}, status="in_progress")
    s.session("napi-5-m", "napi-5", n, name="Bump dependencies", state="working", main=True, since={"seconds": 20}, chat=c15)
    s.dev_queue("napi-5-m", ["Also bump the lockfile maintainers' script versions."])
    s.scheduled("napi-5-m", "After the bump lands, regenerate the OpenAPI client.", 6, 1)
    s.scheduled("napi-5-m", "Then open the PR and request review from the platform team.", 7, 2)

    # ===== atlas-dashboard ====================================================
    a = "atlas-dashboard"
    s.worktree(a, "atls-1", "feat/data-visualization", sha, {"days": 2}, 0)
    s.worktree(a, "atls-2", "refactor/component-library", sha, {"days": 3}, 1)
    s.worktree(a, "atls-3", "feat/export-pipeline", sha, {"days": 2}, 2)
    s.worktree(a, "atls-4", "feat/search", sha, {"days": 1}, 3)
    s.worktree(a, "atls-5", "chore/deps", sha, {"days": 1}, 4)
    s.worktree(a, "atls-6", "fix/tooltip", sha, {"days": 1}, 5)
    s.session("atls-1-m", "atls-1", a, name="Revenue chart", state="idle", main=True, since={"hours": 2},
              chat=story_dataviz(s, "atls-1-m"))
    s.session("atls-2-m", "atls-2", a, name="Split the component library", state="idle", main=True, mode=MODE_CURSOR,
              since={"hours": 25}, chat=story_plan_8_old(s, "atls-2-m"))
    s.session("atls-3-m", "atls-3", a, name="Export pipeline", state="working", main=True, since={"seconds": 50},
              chat=story_export_6(s, "atls-3-m"))
    s.session("atls-4-m", "atls-4", a, name="Dashboard search", state="waiting_for_human", main=True,
              since={"minutes": 20}, chat=story_search(s, "atls-4-m"))
    s.session("atls-5-m", "atls-5", a, name="Dependency upgrades", state="idle", main=True, since={"hours": 4},
              chat=story_deps_7(s, "atls-5-m"))
    s.session("atls-6-m", "atls-6", a, name="Tooltip bug sweep", state="idle", main=True, since={"hours": 3},
              chat=story_tooltip_8(s, "atls-6-m"))

    # ===== forge-cli ==========================================================
    f = "forge-cli"
    s.worktree(f, "frge-1", "feat/plugin-system", sha, {"days": 2}, 0)
    s.worktree(f, "frge-2", "docs/api-reference", sha, {"days": 4}, 1)
    s.worktree(f, "frge-3", "feat/release", sha, {"days": 1}, 2)
    s.worktree(f, "frge-4", "chore/migration", sha, {"days": 1}, 3)

    # Scene 9: Rich Chat parent, 4 children (working, waiting for agent, idle, done)
    s.session("frge-1-m", "frge-1", f, name="Plugin system", state="working", main=True, since={"minutes": 2},
              chat=story_parent(s, "frge-1-m", "Design and build the plugin system: loader, manifest, sandbox, CLI hooks.",
                                ago={"minutes": 50}, plan=[
                                    P("Loader and manifest schema", "completed"), P("Sandbox runner", "in_progress"),
                                    P("CLI hook points"), P("Docs")]))
    kids9 = [("Plugin loader", "working"), ("Manifest schema", "waiting_for_human"), ("CLI hooks", "idle"), ("Sandbox spike", "done")]
    for i, (nm, st) in enumerate(kids9, 1):
        sid = f"frge-1-a{i}"
        s.session(sid, "frge-1", f, name=nm, state=st, parent="frge-1-m", since={"minutes": 5 + i * 3},
                  chat=filler(sid, s, f"{nm}: implement the piece assigned by the parent",
                              ["/src/plugins/index.ts", f"/src/plugins/{nm.split()[1].lower()}.ts"], ago={"minutes": 40}))
    s.session("frge-2-m", "frge-2", f, name="API reference", state="done", main=True, since={"hours": 5},
              chat=filler("frge-2-m", s, "Write the API reference for the public commands",
                          ["/docs/api.md", "/docs/api.md"], ago={"hours": 7}))

    # Scene 11: THE one Terminal (tmux) agent, parent of 8 Rich Chat subagents
    s.session("frge-3-m", "frge-3", f, name="Release 2.0", state="working", main=True, channel="tmux",
              since={"seconds": 30}, prompt="Cut the 2.0 release: changelog, version bumps, tags, smoke tests.")
    kids11 = [("Changelog", "working"), ("Version bumps", "working"), ("Smoke tests", "waiting_for_human"),
              ("Homebrew formula", "idle"), ("Docs site", "idle"), ("Tag and sign", "done"), ("Release notes", "done"),
              ("Windows build", "exited")]
    for i, (nm, st) in enumerate(kids11, 1):
        sid = f"frge-3-a{i}"
        s.session(sid, "frge-3", f, name=nm, state=st, parent="frge-3-m", since={"minutes": 4 + i * 5},
                  reason="exit 1" if st == "exited" else None,
                  chat=filler(sid, s, f"{nm} for the 2.0 release", ["/release/plan.md", f"/release/{i}.md"], ago={"minutes": 90}))

    # Scene 10: Rich Chat parent, 11 children, long names, mixed states, 2 working past the overflow, 1 archived
    s.session("frge-4-m", "frge-4", f, name="Migrate the storage layer", state="working", main=True, since={"minutes": 1},
              chat=story_parent(s, "frge-4-m", "Migrate every storage backend to the new driver interface, one subagent each.",
                                ago={"hours": 1, "minutes": 30}, plan=[
                                    P("Define the driver interface", "completed"), P("Port the 11 backends", "in_progress"),
                                    P("Delete the old adapters"), P("Benchmark before/after")]))
    kids10 = [
        ("Migrate the postgres backend including the connection pooling and prepared statements", "idle"),
        ("Migrate sqlite", "done"), ("Migrate the S3-compatible object store adapter", "done"),
        ("Migrate redis cache with a very long descriptive name that will be truncated", "waiting_for_human"),
        ("Migrate mysql", "idle"), ("Migrate filesystem backend", "done"), ("Migrate memory backend", "idle"),
        ("Migrate GCS adapter", "exited"), ("Migrate azure blob", "idle"),
        ("Migrate etcd (working)", "working"), ("Migrate dynamodb (working)", "working")]
    for i, (nm, st) in enumerate(kids10, 1):
        sid = f"frge-4-a{i}"
        s.session(sid, "frge-4", f, name=nm, state=st, parent="frge-4-m", archived=(i == 7),
                  since={"minutes": 3 + i * 2}, chat=filler(sid, s, nm, ["/src/storage/driver.ts", f"/src/storage/b{i}.ts"],
                                                           ago={"minutes": 80}))
    s.dev_queue("frge-4-m", ["Pause after the postgres backend and show me the diff.",
                             "Skip the legacy GCS adapter; it is being removed.",
                             "Also run the benchmark on the arm64 runner."])
    for j, m in enumerate(["Run the compatibility suite against staging.", "Remove the legacy adapters once green.",
                           "Post the benchmark table in the PR."], 1):
        s.scheduled("frge-4-m", m, 2 + j, j)

    # ===== luminary-docs ======================================================
    l = "luminary-docs"
    s.worktree(l, "ldoc-1", "feat/image-rendering-demo", sha, {"days": 5}, 0)
    s.worktree(l, "ldoc-2", "docs/guide", sha, {"days": 2}, 1)
    s.worktree(l, "ldoc-3", "docs/api", sha, {"hours": 20}, 2)
    s.session("ldoc-1-m", "ldoc-1", l, name="Image rendering demo", state="idle", main=True, since={"hours": 6},
              chat=story_chat_images(s, "ldoc-1-m"))

    # Scene 12: idle, no plan, three previous sessions (summary / very long title / nothing carried over)
    p1, p2, p3 = "ldoc-2-p1", "ldoc-2-p2", "ldoc-2-p3"
    long_title = ("Rewrite the entire getting started guide so a brand new contributor can go from zero to a running "
                  "local environment, a first passing test and a first pull request without asking anyone for help")
    s.session(p1, "ldoc-2", l, name="Outline the guide", state="done", archived=True, superseded_by=p2, since={"days": 2},
              carry="none", summary=None, chat=filler(p1, s, "Outline the guide", ["/docs/guide.md", "/docs/guide.md"], ago={"days": 2}))
    s.session(p2, "ldoc-2", l, name=long_title, state="done", archived=True, superseded_by=p3, since={"days": 1, "hours": 6},
              mode=MODE_CURSOR, carry="transcript", summary=None,
              chat=filler(p2, s, "Rewrite the guide", ["/docs/guide.md", "/docs/guide.md"], ago={"days": 1, "hours": 8}, provider="cursor"))
    s.session(p3, "ldoc-2", l, name="Fill in the install section", state="done", archived=True, superseded_by="ldoc-2-m",
              since={"days": 1}, carry="summary",
              summary="Install section drafted for macOS and Linux. Decisions: use pnpm, document the Docker sandbox "
                      "as the default path, defer the Windows notes. Open: screenshots for step 3.",
              chat=filler(p3, s, "Fill in the install section", ["/docs/install.md", "/docs/install.md"], ago={"days": 1, "hours": 2}))
    head = filler("ldoc-2-m", s, "Add the troubleshooting chapter", ["/docs/troubleshooting.md", "/docs/troubleshooting.md"],
                  ago={"hours": 3})
    head.rows.insert(1, {  # a break card at the top of the carried-over history
        "id": "ldoc-2-m-brk1", "sessionId": "ldoc-2-m", "ts": iso(s.ago(hours=3, minutes=1)), "provider": PROVIDER,
        "kind": "session_break", "breakKind": "reset", "carryOver": "summary", "fromMode": "Claude Code", "toMode": "Claude Code",
        "fromProvider": PROVIDER, "toProvider": PROVIDER})
    s.session("ldoc-2-m", "ldoc-2", l, name="Troubleshooting chapter", state="idle", main=True, since={"hours": 3}, chat=head)

    # Scene 13: idle, brand new, no plan, no previous sessions, no transcript at all
    s.session("ldoc-3-m", "ldoc-3", l, name="API docs", state="idle", main=True, since={"hours": 20})

    # Scene 14: direct (no worktree) Rich Chat agent, done, diff-block variety
    s.session("ldoc-d1", None, l, name="Tidy the docs folder", state="done", since={"hours": 6},
              chat=story_direct_edits(s, "ldoc-d1"))
    s.db.execute("UPDATE projects SET directSessionSeq = 2 WHERE id = ?", (l,))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--vst-dir", default=os.path.join(os.environ.get("HOME", "."), ".vibe-station"))
    ap.add_argument("--projects-dir", default=os.path.join(os.environ.get("HOME", "."), "projects"))
    ap.add_argument("--now", help="ISO8601 'now' override (tests)")
    args = ap.parse_args()
    now = datetime.fromisoformat(args.now.replace("Z", "+00:00")) if args.now else datetime.now(timezone.utc)
    vst = Path(args.vst_dir)
    vst.mkdir(parents=True, exist_ok=True)
    s = Seed(vst, Path(args.projects_dir), now)
    build(s)
    n_sessions = s.db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
    n_tmux = s.db.execute("SELECT COUNT(*) FROM sessions WHERE channel = 'tmux'").fetchone()[0]
    s.finish()
    print(f"[seed-rich] {n_sessions} sessions ({n_tmux} Terminal), db at {vst / 'vibe-station.db'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
