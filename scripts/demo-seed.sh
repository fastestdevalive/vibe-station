#!/usr/bin/env bash
# demo-seed.sh — Seeds realistic demo data for README screenshots and for the
# "Demo scenes" design board (chat-ui-polish board 7).
#
# Creates 4 git repos, 19 worktrees, 47 sessions (46 Rich Chat, ONE Terminal),
# a populated worktree checkout (for the file-tree screenshot) and persisted
# Rich Chat transcripts with plan rows, tool/diff blocks and subagent links.
# Runs once inside the container BEFORE the daemon starts (see dev-entrypoint.sh).
#
# How the data gets in: the git repos, modes.json and file trees are written
# here; the structured rows (projects/worktrees/sessions, scheduled sends and
# every session's messages.jsonl) are written by scripts/demo-seed/seed_rich.py
# straight into ~/.vibe-station/vibe-station.db. The daemon imports each
# messages.jsonl into the session's messages.db the first time its transcript is
# opened, and derives SessionMeta.plan from the stored `plan` rows. Rich Chat
# (channel json) sessions are skipped by the 1 s lifecycle poller, so the stored
# state (working / waiting_for_human / ...) is what the UI shows. No provider is
# ever called. Times are relative to the moment of seeding.
#
# Scenes (project / branch -> session id; board numbers):
#   1  northstar-api   feat/rate-limiting        napi-2-m   working, plan 3 of 7 (1 running), wide echo line,
#                                                           10-column table, multi-hunk + long diff
#   2  northstar-api   feat/auth-middleware      napi-1-m   working, plan with no running step, 2 priorities
#                                                (+ napi-1-a1 idle, napi-1-a2 working: extra tabs)
#   3  northstar-api   fix/db-connection-pool    napi-3-m   working, 5 of 5 steps done, turn not over
#   4  atlas-dashboard feat/data-visualization   atls-1-m   idle, plan 7 of 7, turn over
#   5  atlas-dashboard feat/search               atls-4-m   needs you, stopped at step 4 of 7
#   6  atlas-dashboard feat/export-pipeline      atls-3-m   working, plan 3 of 7 from the turn before, no update this turn
#   7  atlas-dashboard chore/deps                atls-5-m   idle, plan 3 of 7, one user turn ended since the plan
#   8  atlas-dashboard fix/tooltip               atls-6-m   idle, 25 steps / 18 done / one very long step
#   8b atlas-dashboard refactor/component-library atls-2-m  idle, plan 25 hours old (the "Plan 8 by time" rule)
#   9  forge-cli       feat/plugin-system        frge-1-m   RC parent + 4 subagents: working, waiting, idle, done
#   10 forge-cli       chore/migration           frge-4-m   RC parent + 11 subagents (long names, 1 archived, 2 working
#                                                           past the overflow), plan, 3 scheduled sends
#   11 forge-cli       feat/release              frge-3-m   the ONLY Terminal agent + 8 RC subagents (2 working, 1 waiting,
#                                                           2 idle, 2 done, 1 exited)
#   12 luminary-docs   docs/guide                ldoc-2-m   idle, no plan, 3 previous sessions (summary / very long
#                                                           title / nothing carried over)
#   13 luminary-docs   docs/api                  ldoc-3-m   idle, new, no plan, no transcript, no previous sessions
#   14 luminary-docs   (no worktree)             ldoc-d1    direct agent, done: new / deleted / renamed / failed edit,
#                                                           two-hunk edit
#   15 northstar-api   chore/bump                napi-5-m   working, plan, 2 pending scheduled sends
# Not reachable from seed alone (runtime state): queued messages (scenes 1, 10, 15), the busy Send/Stop switch,
# offline.

set -euo pipefail

HOME_DIR="${HOME:-/home/vst}"
VST="$HOME_DIR/.vibe-station"
PROJECTS="$HOME_DIR/projects"
TRANSCRIPTS="$HOME_DIR/.transcripts"

# Idempotency guard so a restart doesn't double-seed.
if [ -f "$VST/.seeded" ]; then
  echo "[seed] already seeded, skipping data init"
else
  echo "[seed] seeding demo data..."

  mkdir -p "$VST/projects" "$VST/logs" "$PROJECTS" "$TRANSCRIPTS"

  # ─── 1. Stub CLIs (claude, cursor-agent) ────────────────────────────────────
  # If host hasn't mounted real binaries, drop in stubs so modes.json validates.
  for bin in claude cursor-agent; do
    if [ ! -x "/usr/local/bin/$bin" ]; then
      cat >"/usr/local/bin/$bin" <<'STUB' 2>/dev/null || true
#!/usr/bin/env bash
# vibe-station screenshot stub — never invoked, just satisfies PATH lookup.
exec sleep infinity
STUB
      chmod +x "/usr/local/bin/$bin" 2>/dev/null || true
    fi
  done

  # ─── 2. Fake git repos ──────────────────────────────────────────────────────
  init_repo() {
    local name=$1
    local dir="$PROJECTS/$name"
    rm -rf "$dir"
    mkdir -p "$dir"
    git -C "$dir" init -q -b main
    git -C "$dir" config user.email "demo@vibe-station.dev"
    git -C "$dir" config user.name "Demo"
    echo "# $name" >"$dir/README.md"
    git -C "$dir" add . >/dev/null
    git -C "$dir" commit -q -m "init"
  }
  init_repo northstar-api
  init_repo atlas-dashboard
  init_repo forge-cli
  init_repo luminary-docs


  # ─── 3. modes.json ──────────────────────────────────────────────────────────
  cat >"$VST/modes.json" <<'JSON'
[
  {
    "id": "mode-claude-001",
    "name": "Claude Code",
    "cli": "claude",
    "context": "You are an expert full-stack TypeScript engineer. Write clean, well-tested code and explain your changes succinctly.",
    "createdAt": "2025-05-01T09:00:00.000Z"
  },
  {
    "id": "mode-cursor-001",
    "name": "Cursor Agent",
    "cli": "cursor",
    "context": "You are a senior engineer focused on code quality and performance. Prefer small, surgical changes.",
    "createdAt": "2025-05-01T09:05:00.000Z"
  }
]
JSON

  # ─── 4. Sessions, worktrees, plans, transcripts (Rich Chat scenes) ──────────
  # Structured rows go straight into vibe-station.db BEFORE the daemon starts
  # (see scripts/demo-seed/seed_rich.py); the boot-time legacy manifest import
  # is told these projects are already migrated, so no manifest.json is written.
  mkdir -p "$VST/projects"
  command -v python3 >/dev/null || { echo "[seed] FATAL: python3 is required (scripts/demo-seed/seed_rich.py)" >&2; exit 1; }
  python3 "$(dirname "${BASH_SOURCE[0]}")/demo-seed/seed_rich.py" \
    --vst-dir "$VST" --projects-dir "$PROJECTS"

  # ─── 4b. Real git worktrees + onboarding done ──────────────────────────────
  # seed_rich.py only creates empty worktree dirs; Files/Changes then show
  # {"error":"git status failed"}. Turn every still-empty dir into a real linked
  # worktree on its branch (napi-1 / ldoc-1 are populated and `git init`ed below,
  # so they are skipped here). Runs as the daemon's user, so no ownership /
  # safe.directory problem.
  python3 - "$VST" "$PROJECTS" <<'PY'
import os, sqlite3, subprocess, sys
vst, projects = sys.argv[1], sys.argv[2]
db = sqlite3.connect(os.path.join(vst, "vibe-station.db"))
for wid, pid, branch in db.execute("SELECT id, projectId, branch FROM worktrees").fetchall():
    d = os.path.join(vst, "projects", pid, "worktrees", wid)
    if wid in ("napi-1", "ldoc-1") or (os.path.isdir(d) and os.listdir(d)):
        continue
    r = subprocess.run(["git", "-C", os.path.join(projects, pid), "worktree", "add", "-q", "-b", branch, d, "main"],
                       capture_output=True, text=True)
    if r.returncode:
        print(f"[seed] worktree {wid} ({branch}) failed: {r.stderr.strip()}", file=sys.stderr)
PY
  # Same file POST /api/oobe/complete writes (rust/vst-routes/src/oobe.rs).
  cat >"$VST/oobe.json" <<'JSON'
{"completed": true, "step1_confirmed": true, "step2_confirmed": true, "auto_bundle_created_for": []}
JSON

  # ─── 5. Populate napi-1 worktree checkout (file tree + preview) ────────────
  WT="$VST/projects/northstar-api/worktrees/napi-1"
  mkdir -p "$WT/src/routes" "$WT/src/middleware" "$WT/src/db/migrations" \
           "$WT/src/models" "$WT/src/utils" "$WT/docs" "$WT/tests"

  cat >"$WT/package.json" <<'JSON'
{
  "name": "northstar-api",
  "version": "0.4.0",
  "description": "Northstar REST API — auth, rate limiting, webhooks",
  "main": "dist/server.js",
  "scripts": {
    "dev": "tsx watch src/server.ts",
    "build": "tsc",
    "start": "node dist/server.js",
    "test": "jest",
    "lint": "eslint src tests"
  },
  "dependencies": {
    "fastify": "^4.27.0",
    "jsonwebtoken": "^9.0.2",
    "pg": "^8.11.5",
    "zod": "^3.23.8"
  },
  "devDependencies": {
    "@types/jest": "^29.5.12",
    "@types/jsonwebtoken": "^9.0.6",
    "@types/node": "^20.12.12",
    "jest": "^29.7.0",
    "tsx": "^4.10.0",
    "typescript": "^5.4.5"
  }
}
JSON

  cat >"$WT/tsconfig.json" <<'JSON'
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "Node16",
    "moduleResolution": "Node16",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "declaration": true
  },
  "include": ["src/**/*"]
}
JSON

  cat >"$WT/.env.example" <<'ENV'
PORT=3000
DATABASE_URL=postgres://localhost:5432/northstar
JWT_SECRET=change-me-in-prod
JWT_ACCESS_TTL=15m
JWT_REFRESH_TTL=7d
RATE_LIMIT_WINDOW=60
RATE_LIMIT_MAX=100
ENV

  cat >"$WT/README.md" <<'MD'
# northstar-api

REST API for the Northstar product. Built with Fastify, Postgres, and JWT auth.

## Quick start

```bash
pnpm install
cp .env.example .env
pnpm dev
```

## Routes

- `POST /auth/login`   — issue access + refresh tokens
- `POST /auth/refresh` — exchange refresh token
- `GET  /users/me`     — return current user (auth required)
- `GET  /health`       — liveness probe
MD

  cat >"$WT/src/server.ts" <<'TS'
import Fastify from "fastify";
import { registerRoutes } from "./app.js";

const app = Fastify({ logger: true });
registerRoutes(app);

const port = Number(process.env.PORT ?? 3000);
app.listen({ port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
TS

  cat >"$WT/src/app.ts" <<'TS'
import type { FastifyInstance } from "fastify";
import { authRoutes } from "./routes/auth.js";
import { userRoutes } from "./routes/users.js";
import { healthRoutes } from "./routes/health.js";

export function registerRoutes(app: FastifyInstance): void {
  app.register(healthRoutes);
  app.register(authRoutes, { prefix: "/auth" });
  app.register(userRoutes, { prefix: "/users" });
}
TS

  cat >"$WT/src/routes/auth.ts" <<'TS'
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { signAccess, signRefresh, verifyRefresh } from "../utils/jwt.js";
import { findUserByEmail } from "../models/User.ts";
import { verifyPassword } from "../utils/crypto.js";

const LoginBody = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post("/login", async (req, reply) => {
    const { email, password } = LoginBody.parse(req.body);
    const user = await findUserByEmail(email);
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return reply.status(401).send({ error: "Invalid credentials" });
    }
    return {
      accessToken: signAccess({ sub: user.id, roles: user.roles }),
      refreshToken: signRefresh({ sub: user.id }),
    };
  });

  app.post("/refresh", async (req, reply) => {
    const { token } = req.body as { token: string };
    const payload = verifyRefresh(token);
    if (!payload) return reply.status(401).send({ error: "Invalid token" });
    return { accessToken: signAccess({ sub: payload.sub, roles: [] }) };
  });
}
TS

  cat >"$WT/src/routes/users.ts" <<'TS'
import type { FastifyInstance } from "fastify";
import { authMiddleware } from "../middleware/authMiddleware.js";
import { findUserById } from "../models/User.ts";

export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", authMiddleware);

  app.get("/me", async (req) => {
    const user = await findUserById(req.user!.sub);
    return { id: user.id, email: user.email, roles: user.roles };
  });
}
TS

  cat >"$WT/src/routes/health.ts" <<'TS'
import type { FastifyInstance } from "fastify";

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async () => ({ ok: true, time: new Date().toISOString() }));
}
TS

  cat >"$WT/src/middleware/authMiddleware.ts" <<'TS'
import type { FastifyRequest, FastifyReply } from "fastify";
import { verifyAccess } from "../utils/jwt.js";

declare module "fastify" {
  interface FastifyRequest {
    user?: { sub: string; roles: string[] };
  }
}

/**
 * JWT bearer auth. Reads `Authorization: Bearer <token>`, verifies the
 * signature + expiry, and attaches the decoded payload to `req.user`.
 */
export async function authMiddleware(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) {
    return reply.status(401).send({ error: "Missing bearer token" });
  }
  const token = header.slice("Bearer ".length);
  const payload = verifyAccess(token);
  if (!payload) {
    return reply.status(401).send({ error: "Invalid or expired token" });
  }
  req.user = { sub: payload.sub, roles: payload.roles ?? [] };
}

/** Role-based access guard — use as a per-route preHandler. */
export function requireRole(role: string) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user?.roles.includes(role)) {
      return reply.status(403).send({ error: `Requires role '${role}'` });
    }
  };
}
TS

  cat >"$WT/src/middleware/cors.ts" <<'TS'
import cors from "@fastify/cors";
import type { FastifyInstance } from "fastify";

export async function registerCors(app: FastifyInstance): Promise<void> {
  await app.register(cors, {
    origin: process.env.CORS_ORIGIN ?? true,
    credentials: true,
  });
}
TS

  cat >"$WT/src/middleware/rateLimiter.ts" <<'TS'
import type { FastifyRequest, FastifyReply } from "fastify";

const buckets = new Map<string, { count: number; reset: number }>();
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
TS

  cat >"$WT/src/db/pool.ts" <<'TS'
import pg from "pg";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
});

export async function query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  const res = await pool.query(sql, params);
  return res.rows as T[];
}
TS

  cat >"$WT/src/db/migrations/001_create_users.sql" <<'SQL'
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  roles         TEXT[] NOT NULL DEFAULT ARRAY['user'],
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX users_email_idx ON users (email);
SQL

  cat >"$WT/src/db/migrations/002_create_sessions.sql" <<'SQL'
CREATE TABLE IF NOT EXISTS sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  refresh_token   TEXT NOT NULL UNIQUE,
  user_agent      TEXT,
  ip_address      INET,
  expires_at      TIMESTAMPTZ NOT NULL,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX sessions_user_id_idx ON sessions (user_id);
SQL

  cat >"$WT/src/models/User.ts" <<'TS'
import { query } from "../db/pool.js";

export interface User {
  id: string;
  email: string;
  passwordHash: string;
  roles: string[];
  createdAt: Date;
}

export async function findUserByEmail(email: string): Promise<User | null> {
  const rows = await query<User>(
    "SELECT id, email, password_hash AS \"passwordHash\", roles, created_at AS \"createdAt\" FROM users WHERE email = $1",
    [email],
  );
  return rows[0] ?? null;
}

export async function findUserById(id: string): Promise<User> {
  const rows = await query<User>(
    "SELECT id, email, password_hash AS \"passwordHash\", roles, created_at AS \"createdAt\" FROM users WHERE id = $1",
    [id],
  );
  if (!rows[0]) throw new Error(`User ${id} not found`);
  return rows[0];
}
TS

  cat >"$WT/src/models/Session.ts" <<'TS'
import { query } from "../db/pool.js";

export interface SessionRow {
  id: string;
  userId: string;
  refreshToken: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

export async function createSession(
  userId: string,
  refreshToken: string,
  ttlSeconds: number,
): Promise<SessionRow> {
  const rows = await query<SessionRow>(
    `INSERT INTO sessions (user_id, refresh_token, expires_at)
     VALUES ($1, $2, NOW() + ($3 || ' seconds')::interval)
     RETURNING id, user_id AS "userId", refresh_token AS "refreshToken",
               expires_at AS "expiresAt", revoked_at AS "revokedAt"`,
    [userId, refreshToken, ttlSeconds],
  );
  return rows[0]!;
}

export async function revokeSession(id: string): Promise<void> {
  await query("UPDATE sessions SET revoked_at = NOW() WHERE id = $1", [id]);
}
TS

  cat >"$WT/src/utils/jwt.ts" <<'TS'
import jwt, { type SignOptions } from "jsonwebtoken";

const SECRET = process.env.JWT_SECRET ?? "dev-only-secret";
const ACCESS_TTL = process.env.JWT_ACCESS_TTL ?? "15m";
const REFRESH_TTL = process.env.JWT_REFRESH_TTL ?? "7d";

export interface AccessPayload {
  sub: string;
  roles: string[];
}

export interface RefreshPayload {
  sub: string;
}

const opts = (ttl: string): SignOptions => ({ expiresIn: ttl as SignOptions["expiresIn"] });

export function signAccess(payload: AccessPayload): string {
  return jwt.sign(payload, SECRET, opts(ACCESS_TTL));
}

export function signRefresh(payload: RefreshPayload): string {
  return jwt.sign(payload, SECRET, opts(REFRESH_TTL));
}

export function verifyAccess(token: string): AccessPayload | null {
  try {
    return jwt.verify(token, SECRET) as AccessPayload;
  } catch {
    return null;
  }
}

export function verifyRefresh(token: string): RefreshPayload | null {
  try {
    return jwt.verify(token, SECRET) as RefreshPayload;
  } catch {
    return null;
  }
}
TS

  cat >"$WT/src/utils/crypto.ts" <<'TS'
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb);

export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = (await scrypt(plain, salt, 64)) as Buffer;
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(hashHex, "hex");
  const actual = (await scrypt(plain, salt, 64)) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
TS

  cat >"$WT/tests/auth.test.ts" <<'TS'
import { signAccess, verifyAccess } from "../src/utils/jwt";

describe("jwt", () => {
  it("round-trips a payload", () => {
    const token = signAccess({ sub: "u1", roles: ["admin"] });
    const decoded = verifyAccess(token);
    expect(decoded?.sub).toBe("u1");
    expect(decoded?.roles).toContain("admin");
  });

  it("rejects garbage", () => {
    expect(verifyAccess("nope")).toBeNull();
  });
});
TS

  cat >"$WT/tests/users.test.ts" <<'TS'
import { authMiddleware } from "../src/middleware/authMiddleware";

describe("authMiddleware", () => {
  it("rejects missing bearer", async () => {
    const req: any = { headers: {} };
    const reply: any = { status: jest.fn().mockReturnThis(), send: jest.fn() };
    await authMiddleware(req, reply);
    expect(reply.status).toHaveBeenCalledWith(401);
  });
});
TS

  cat >"$WT/docs/API.md" <<'MD'
# API Reference

## Authentication

All `/users/*` routes require a valid `Authorization: Bearer <token>` header.

### POST /auth/login

```json
{ "email": "alice@example.com", "password": "hunter22hunter22" }
```

Returns `{ accessToken, refreshToken }`.

### POST /auth/refresh

```json
{ "token": "<refresh-token>" }
```

Returns `{ accessToken }`.

## Users

### GET /users/me

Returns the authenticated user — `{ id, email, roles }`.
MD

  cat >"$WT/docs/PLAN.md" <<'MD'
# Auth Middleware — Implementation Plan

> Owner: agent-claude · Branch: `feat/auth-middleware` · Status: in progress

## Goal

Ship JWT bearer-token auth middleware for the Northstar API.
Cover token issuance, validation, role-based access, and refresh — with full test
coverage and zero changes to existing `/health` traffic.

## Phases

### Phase 1 — Token infrastructure ✅

- [x] Add `jsonwebtoken` dependency
- [x] `src/utils/jwt.ts` — `signAccess`, `signRefresh`, `verifyAccess`, `verifyRefresh`
- [x] Configurable TTLs via `JWT_ACCESS_TTL` / `JWT_REFRESH_TTL`
- [x] Round-trip unit tests

### Phase 2 — Middleware ✅

- [x] `src/middleware/authMiddleware.ts` — Bearer extraction + verify
- [x] Attach `req.user = { sub, roles }`
- [x] 401 on missing / invalid / expired token
- [x] Wire into `userRoutes` via `addHook("preHandler", ...)`

### Phase 3 — Role-based access (in progress) ⏳

- [x] `requireRole(role)` factory
- [ ] Apply `requireRole("admin")` to admin-only routes
- [ ] Audit log for denied requests
- [ ] Tests for the matrix `{user, admin} × {allowed, denied}`

### Phase 4 — Refresh + revocation

- [ ] `POST /auth/refresh` — exchange refresh for fresh access token
- [ ] Store refresh tokens in `sessions` table
- [ ] `POST /auth/logout` — revoke current refresh token
- [ ] Background job to prune expired sessions

### Phase 5 — Hardening

- [ ] Rate-limit `/auth/login` (5 req/min/IP)
- [ ] Constant-time password compare (already using `scrypt` + `timingSafeEqual`)
- [ ] Rotate `JWT_SECRET` strategy (kid claim + verify against keyset)

## Risks

| Risk | Mitigation |
|---|---|
| Long-lived access tokens | 15m TTL + short refresh window |
| Refresh token leak | Single-use refresh tokens, revoke on use |
| Role drift | Re-fetch roles from DB on each request? Decide in Phase 3 |

## Open questions

- Do we need multi-tenant scoping in Phase 1 or can it wait?
- Redis vs Postgres for the revocation store — Postgres is simpler; Redis is faster.
- Should the access token carry the full role list or just a stable claim?

## Test plan

- Unit: jwt sign/verify, middleware happy + sad paths, requireRole matrix
- Integration: `/auth/login` → `/users/me` → `/auth/refresh` → revoked token rejected
- Load: 1000 rps against `/users/me` for 60s — p99 < 50ms
MD

  # Make the worktree a git repo so file-watcher / status calls don't error.
  git -C "$WT" init -q -b feat/auth-middleware
  git -C "$WT" config user.email "demo@vibe-station.dev"
  git -C "$WT" config user.name "Demo Agent"
  git -C "$WT" add . >/dev/null
  git -C "$WT" commit -q -m "feat(auth): scaffold middleware + tests + plan"

  # ─── 6b. Populate ldoc-1 worktree checkout (image-rendering demo) ──────────
  WT="$VST/projects/luminary-docs/worktrees/ldoc-1"
  mkdir -p "$WT/docs/images" "$WT/screenshots" "$WT/assets"

  cat >"$WT/README.md" <<'MD'
# Luminary Docs

Luminary Docs is a documentation platform for teams that care about clarity.
It combines structured writing tools with a powerful search engine so your
engineering knowledge stays discoverable as the team grows.

## Features

- Markdown-first authoring with live preview
- Version-controlled docs alongside your code
- Full-text search across all projects
- Diagram-as-code via Mermaid

## Hero

![Hero Screenshot](./screenshots/hero.png)

## Brand

![Logo](./assets/logo.png)

## Getting Started

```bash
npm install
npm run dev
```

Browse to `http://localhost:4000` and sign in with your GitHub account.
MD

  mkdir -p "$WT/docs"
  cat >"$WT/docs/ARCHITECTURE.md" <<'MD'
# Architecture

Luminary Docs is split into three tiers: a browser client, an API server, and
a storage layer. All communication between tiers is JSON over HTTPS.

## System overview

![System overview](./images/overview.png)

## Component flow

```mermaid
flowchart LR
    Browser -->|HTTPS| APIGateway
    APIGateway --> AuthService
    APIGateway --> DocsService
    DocsService --> PostgreSQL
    DocsService --> SearchIndex[(Meilisearch)]
    AuthService --> PostgreSQL
```

## Request lifecycle

```mermaid
sequenceDiagram
    participant B as Browser
    participant G as API Gateway
    participant A as Auth Service
    participant D as Docs Service
    participant DB as PostgreSQL

    B->>G: GET /docs/:id (Bearer token)
    G->>A: verify token
    A-->>G: { sub, roles }
    G->>D: GET /docs/:id
    D->>DB: SELECT * FROM docs WHERE id = ?
    DB-->>D: doc row
    D-->>G: { id, title, body, ... }
    G-->>B: 200 OK
```

## Services

### API Gateway

The gateway is a thin Fastify proxy. It handles TLS termination, rate
limiting, and JWT verification before forwarding requests downstream. No
business logic lives here.

### Auth Service

Issues short-lived JWT access tokens (15 min) and long-lived refresh tokens
(7 days). Tokens are signed with RS256; the public key is published at
`/.well-known/jwks.json` so downstream services can verify without a network
round-trip.

### Docs Service

Stores documents in PostgreSQL (structured metadata + full Markdown body) and
keeps Meilisearch in sync via an outbox pattern. Every write to the `docs`
table appends a row to `doc_events`; a background worker drains the outbox and
updates the search index.

## Data model

| Table | Key columns |
|---|---|
| `users` | id, email, password_hash, roles |
| `docs` | id, project_id, title, body, created_at, updated_at |
| `doc_events` | id, doc_id, event_type, payload, processed_at |
| `projects` | id, name, owner_id, created_at |
MD

  cat >"$WT/docs/DEPLOYMENT.md" <<'MD'
# Deployment

Luminary Docs ships as three Docker images: `luminary-gateway`,
`luminary-auth`, and `luminary-docs`. They are orchestrated with
Docker Compose for local development and Kubernetes in production.

## CI pipeline

![CI pipeline](/assets/ci-pipeline.png)

## Deployment topology

```mermaid
graph TD
    Internet -->|443| LoadBalancer
    LoadBalancer --> GatewayA[Gateway replica A]
    LoadBalancer --> GatewayB[Gateway replica B]
    GatewayA --> AuthPod
    GatewayB --> AuthPod
    GatewayA --> DocsPodA[Docs replica A]
    GatewayB --> DocsPodB[Docs replica B]
    DocsPodA --> PrimaryDB[(PostgreSQL primary)]
    DocsPodB --> PrimaryDB
    DocsPodA --> Meilisearch
    DocsPodB --> Meilisearch
    PrimaryDB --> ReplicaDB[(PostgreSQL replica)]
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string |
| `JWT_SECRET` | yes | RS256 private key PEM |
| `JWKS_URL` | yes | URL of the auth service's JWKS endpoint |
| `SEARCH_URL` | yes | Meilisearch base URL |
| `SEARCH_KEY` | yes | Meilisearch master key |
| `PORT` | no | HTTP port, default 3000 |
| `LOG_LEVEL` | no | Pino log level, default `info` |
| `RATE_LIMIT_MAX` | no | Max requests/min per IP, default 200 |

## Runbook

### Rolling restart

```bash
kubectl rollout restart deployment/luminary-docs
kubectl rollout status  deployment/luminary-docs
```

### Scale out

```bash
kubectl scale deployment/luminary-docs --replicas=4
```

### Database backup

```bash
pg_dump "$DATABASE_URL" | gzip > "backup-$(date +%Y%m%d).sql.gz"
```
MD

  # Binary PNG files — generate solid-color placeholder images via Python so they
  # are large enough to actually be visible in the file preview and markdown view.
  python3 - "$WT" <<'PYEOF'
import zlib, struct, sys, os

def make_png(w, h, r, g, b):
    def chunk(tag, data):
        raw = tag + data
        return struct.pack('>I', len(data)) + raw + struct.pack('>I', zlib.crc32(raw) & 0xffffffff)
    ihdr = chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
    row = b'\x00' + bytes([r, g, b] * w)
    idat = chunk(b'IDAT', zlib.compress(row * h, 9))
    iend = chunk(b'IEND', b'')
    return b'\x89PNG\r\n\x1a\n' + ihdr + idat + iend

wt = sys.argv[1]
images = {
    'screenshots/hero.png':    (480, 280, 41, 128, 185),   # steel blue — hero banner
    'assets/logo.png':         (200, 200, 80, 160, 100),   # green — brand logo
    'assets/ci-pipeline.png':  (600, 160, 160, 80, 120),   # mauve — pipeline diagram
    'docs/images/overview.png':(480, 300, 60, 90, 160),    # indigo — architecture diagram
}
for rel_path, (w, h, r, g, b) in images.items():
    dest = os.path.join(wt, rel_path)
    with open(dest, 'wb') as f:
        f.write(make_png(w, h, r, g, b))
PYEOF

  git -C "$WT" init -q -b feat/image-rendering-demo
  git -C "$WT" config user.email "demo@vibe-station.dev"
  git -C "$WT" config user.name "Demo Agent"
  git -C "$WT" add . >/dev/null
  git -C "$WT" commit -q -m "docs: add architecture and deployment docs with diagrams"

  # ─── 7. Mark seeded ────────────────────────────────────────────────────────
  touch "$VST/.seeded"
  echo "[seed] data init complete"
fi

# ─── 8. Tmux sessions (always reset on container start) ──────────────────────
# Every session in the manifest needs a matching tmux session — otherwise the
# 1Hz lifecycle poller marks them as "exited" and the dashboard rollup is
# wrong. Sessions backing a "working" state additionally need pane activity
# so the activity-delta heuristic doesn't flip them to "idle".
echo "[seed] resetting tmux sessions..."
ALL_TMUX=(
  vr-frge-3-m   # the ONLY Terminal agent (scene 11)
)
for name in "${ALL_TMUX[@]}"; do
  tmux kill-session -t "=$name" 2>/dev/null || true
done

# The transcripts dir lives in the container fs, but `.seeded` lives in the persistent data volume: a
# recreated container with a surviving volume skips the guarded seed above, so the dir and the Terminal
# agent's transcript must be (re)created here, every start (else `cat >_vr-*.sh` fails: No such file).
mkdir -p "$TRANSCRIPTS"
# ─── 6. Terminal transcript for the ONE Terminal agent (scene 11, frge-3-m) ─
cat >"$TRANSCRIPTS/frge-3-m.txt" <<'TRANS'

● I'll cut the 2.0 release. Eight subagents are doing the pieces in parallel:
changelog, version bumps, smoke tests, Homebrew formula, docs site,
tag + sign, release notes and the Windows build.

● Bash(vst session ls --parent $VST_SESSION_ID)
⎿  8 subagents · 2 working · 1 waiting · 2 idle · 2 done · 1 exited

● Waiting for the smoke tests to report before tagging...
TRANS

# Working session: prints transcript + a tiny ticker so the pane hash keeps
# changing and the lifecycle poller keeps it pinned to "working".
start_working_session() {
  local name=$1
  local transcript=${2:-}
  local script="$HOME_DIR/.transcripts/_$name.sh"
  cat >"$script" <<EOF
#!/usr/bin/env bash
$([ -n "$transcript" ] && echo "cat '$transcript'" || echo "printf '\n  [agent thinking...]\n\n'")
i=0
while true; do
  i=\$((i + 1))
  printf '  · tick %d  %s\n' "\$i" "\$(date +%H:%M:%S)"
  sleep 1
done
EOF
  chmod +x "$script"
  tmux new-session -d -s "$name" -x 200 -y 50 "$script"
}

# Scene 11 — the one Terminal agent. "Working" is kept alive by the ticker so
# the 1 s lifecycle poller does not flip it to idle. Every other agent is a
# Rich Chat (channel json) session seeded by demo-seed/seed_rich.py and needs
# no tmux session at all.
start_working_session vr-frge-3-m "$TRANSCRIPTS/frge-3-m.txt"

echo "[seed] tmux sessions ready: $(tmux ls 2>/dev/null | wc -l) running"
echo "[seed] done."
