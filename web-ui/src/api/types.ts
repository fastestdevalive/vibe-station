/** REST/WS types — see docs/ARCHITECTURE.md */

/** Where the daemon found `cloudflared` (mirror of `vst-types` `CloudflaredBinary`). */
export type CloudflaredBinary =
  | { state: "installed"; path: string; version: string }
  | { state: "not_installed" }
  | { state: "unusable"; path: string; error: string };

export interface TunnelState {
  enabled: boolean;
  tunnelUrl: string | null;
  /** Epoch ms when the current tunnel process was started, or null. */
  startedAt?: number | null;
  /** Only present when fetched with `getTunnelStatus({ binary: true })`. */
  binary?: CloudflaredBinary;
  /** Daemon host OS ("macos" | "linux" | "windows"); only with `binary`. */
  hostOs?: string | null;
  /** Install commands, present only when `binary.state !== "installed"`. */
  installHint?: DoctorHintDto | null;
}

export interface MobileQrResponse {
  qrUrl: string;
  expiresAt: number;
}

export interface LocalQrResponse {
  qrUrl: string;
  expiresAt: number;
  connectionType: "tailscale" | "lan";
}

/** Response from GET/PUT /auth/network — live LAN listening state. */
export interface NetworkAccess {
  enabled: boolean;
}

/** Mirrors daemon `TailscaleStatus` (services/tailscaleServe.ts). */
export type TailscaleStatus =
  /** `hostOs`: daemon host's OS ("macos" | "linux" | …); absent from older daemons. */
  | { state: "not_installed"; hostOs?: string | null }
  | { state: "starting" }
  /** `upCommand`: what to type in a terminal (quoted full path when off PATH); absent from older daemons. */
  | { state: "not_connected"; upCommand?: string | null }
  | { state: "needs_operator"; fixCommand: string }
  | { state: "certs_not_enabled"; dnsName: string }
  | { state: "connected_no_serve"; httpsUrl: string; setupCommand: string }
  | { state: "serve_active"; httpsUrl: string }
  | { state: "port_mismatch"; expectedPort: number; actualPort: number; fixCommand: string }
  | { state: "error"; message: string };

/** Response from GET /tailscale/qr — same shape as local/tunnel QR responses. */
export interface TailscaleQrResponse {
  qrUrl: string;
  expiresAt: number;
}

/** Response from POST /tailscale/serve/enable. */
export interface EnableTailscaleResponse {
  httpsUrl: string;
  enabled: boolean;
}

/** Response from POST /tailscale/up (tailscaleServe.runUp). */
export interface TailscaleUpResponse {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  loginUrl: string | null;
}

export interface HealthResponse {
  ok: boolean;
  version: string;
  port: number;
  /** Per-boot id (changes on every daemon start). Empty from an old daemon. */
  bootId: string;
  /** Stable machine id. Public, and not proof of identity. Absent from an old daemon. */
  machineId?: string;
}

// ── Machine and client identity (mirrors rust/vst-types/src/machine.rs) ──

export type MachineKind =
  | "mini"
  | "studio"
  | "laptop"
  | "imac"
  | "tower"
  | "server"
  | "cloud"
  | "pi"
  | "unknown";

export type ValueSource = "detected" | "user";

/** The daemon's machine identity, with user overrides applied. */
export interface Machine {
  id: string;
  name: string;
  nameSource: ValueSource;
  kind: MachineKind;
  kindSource: ValueSource;
  model?: string;
  os: string;
  osVersion: string;
  arch: string;
}

/** `PATCH /machine` body. Absent keeps a value; `null` or `""` clears the override. */
export interface PatchMachineBody {
  name?: string | null;
  kind?: MachineKind | null;
}

export type ClientKind = "web" | "desktop" | "ios_app" | "android_app" | "cli" | "unknown";

/** What a client says about itself. Untrusted; never used for auth. */
export interface ClientInfo {
  kind: ClientKind;
  name?: string;
  model?: string;
  os?: string;
  appVersion?: string;
  clientId?: string;
}

/** `GET /auth/check` success. `machine` is absent from an old daemon. */
export interface AuthCheckResponse {
  ok: boolean;
  machine?: Machine;
}

/** `PATCH /auth/sessions/:id` body. Absent keeps the label; `null` or `""` clears it. */
export interface PatchAuthSessionBody {
  label?: string | null;
}

// Mirrors rust/vst-types/src/rest/update.rs — keep in sync
export type InstallMethod = "curl" | "curl-appimage" | "appimage" | "dmg" | "deb" | "unknown";

export interface UpdateTarget {
  method: InstallMethod;
  path: string;
  version?: string;
  auto: boolean;
}

export type UpdateErrorKind = "check" | "install" | "restart";

export type UpdateReason =
  | "offline"
  | "github_error"
  | "rate_limited"
  | "no_asset"
  | "missing_checksum"
  | "missing_signature"
  | "bad_signature"
  | "downgrade"
  | "checksum_mismatch"
  | "smoke_failed"
  | "permission_denied"
  | "disk_full"
  | "update_in_progress"
  | "restart_busy"
  | "tauri_hosted"
  | "restart_timeout"
  | "boot_failed"
  | "cancelled"
  | "write_failed";

/**
 * `error` of a non-2xx update/restart route body (mirrors `UpdateApiErrorCode`).
 * Route-level codes, any `UpdateReason` (422 install failures), and `string`
 * so a code from a newer daemon still type-checks and falls to a default branch.
 */
export type UpdateApiErrorCode =
  | "mobile_read_only"
  | "update_in_progress"
  | "restart_in_progress"
  | "restart_busy"
  | "tauri_hosted"
  | "not_cancellable"
  | "invalid_version"
  | "no_download"
  | "download_missing"
  | "download_changed"
  | "cannot_open_on_host"
  | "not_on_host"
  | UpdateReason
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
  | (string & {});

/** Non-2xx body of the update/restart routes (mirrors `UpdateApiError`). */
export interface UpdateApiError {
  error: UpdateApiErrorCode;
  message?: string;
  /** `update_in_progress`: who holds the install. */
  startedBy?: "ui" | "cli";
  /** `restart_busy`: sessions a restart would interrupt. */
  impact?: ImpactItem[];
}

export interface UpdateError {
  kind: UpdateErrorKind;
  reason: UpdateReason;
  message: string;
  retryAfter?: string;
}

export type InstallStage = "preflight" | "downloading" | "verifying" | "installing";

export interface InstallProgress {
  stage: InstallStage;
  pct: number;
  startedBy: "ui" | "cli";
}

export type ImpactKind = "working" | "pty" | "json_turn";

export interface ImpactItem {
  sessionId: string;
  name?: string;
  kind: ImpactKind;
}

export interface RestartPending {
  version: string;
  kind: "daemon" | "app";
}

export interface RolledBack {
  failedVersion: string;
  at: string;
}

export interface ManualStep {
  kind: "open_url" | "command" | "text";
  text: string;
  url?: string;
  /**
   * Kept only for older clients (the saved package's own steps): this UI
   * renders `InstallResult.downloaded` itself and drops these. Absent = false.
   */
  compat?: boolean;
}

export interface InstallResult {
  version: string;
  updated: string[];
  manual: ManualStep[];
  debPath?: string;
  /** The package this run saved into the host's downloads folder. */
  downloaded?: DownloadedFile;
}

/** `string & {}`: a kind a newer daemon added (shown as a path only, never opened). */
// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
export type DownloadKind = "dmg" | "deb" | (string & {});

/** A release package the daemon saved into the host's downloads folder (mirrors `DownloadedFile`). */
export interface DownloadedFile {
  /** Release the file belongs to, no "v" prefix. */
  version: string;
  kind: DownloadKind;
  /** Absolute path on the daemon host. */
  path: string;
  sha256: string;
  size: number;
}

/** `POST /api/update/downloaded/open` action (mirrors `OpenDownloadedAction`). */
export type OpenDownloadedAction = "install" | "reveal";

/** The only update shape clients see; always replaced wholesale, never merged. */
export interface UpdateStatus {
  /** Running version, no "v" prefix. */
  current: string;
  latest?: string;
  /** Markdown, <= 64 KB. */
  changelog?: string;
  releaseUrl?: string;
  behindCount: number;
  updateAvailable: boolean;
  skipped: string[];
  installMethod: InstallMethod;
  targets: UpdateTarget[];
  checkedAt?: string;
  lastError?: UpdateError;
  autoCheck: boolean;
  install?: InstallProgress;
  restartPending?: RestartPending;
  rolledBack?: RolledBack;
  lastResult?: InstallResult;
  /** The last saved package while it is still current and on disk. */
  downloaded?: DownloadedFile;
  /** e.g. "linux-x86_64" */
  platform: string;
  noAsset: boolean;
}

/** `GET /api/update/check` — flattened `UpdateStatus` plus `canInstall`. */
export type UpdateCheckResponse = UpdateStatus & {
  /** false for Mobile-scope tokens. */
  canInstall: boolean;
  /** Mobile may start a package-only download; absent from an older daemon. */
  canDownload?: boolean;
  /** On the daemon host: may open/reveal the downloaded package; absent from an older daemon. */
  canOpen?: boolean;
};

export interface Project {
  id: string;
  name: string;
  path: string;
  prefix: string;
  /** True if this is a git repository; false for non-git directories. */
  isGit: boolean;
  /** Default branch (git projects only). */
  defaultBranch?: string;
  createdAt: string;
  /** When true, the project and all its worktrees are hidden from the sidebar
   *  and dashboard. Always emitted by the daemon (defaults to false). */
  hidden: boolean;
  /** True when LSP features (code navigation, outline) are enabled for this project.
   *  Always emitted by the daemon (defaults to false). */
  lspEnabled: boolean;
  /** Custom project icon (`file:<path>`, relative to project root). */
  icon?: string | null;
  /** Placeholder icon key when no `icon` is set. */
  iconPlaceholder?: string | null;
  /** ISO8601 — set when the project is pinned. */
  pinnedAt?: string | null;
}

/** Allowed `Project.iconPlaceholder` glyph keys (mirrored from `vst-types`). */
export const PROJECT_ICON_PLACEHOLDERS = [
  "term",
  "code",
  "globe",
  "phone",
  "box",
  "rocket",
  "flask",
  "book",
  "pen",
  "palette",
  "film",
  "terminal",
] as const;

export type ProjectIconPlaceholder = (typeof PROJECT_ICON_PLACEHOLDERS)[number];

export interface PatchProjectBody {
  hidden?: boolean;
  icon?: string | null;
  iconPlaceholder?: string | null;
}

export interface PostProjectIconBody {
  path?: string;
  placeholder?: string;
  ifUnset?: boolean;
}

export interface Worktree {
  id: string;
  projectId: string;
  /** Cosmetic display name (F2). Falls back to `branch` when null/absent. */
  name?: string | null;
  branch: string;
  baseBranch: string;
  baseSha?: string;
  createdAt: string;
  /**
   * ISO8601 timestamp set when the user pins this worktree to the top of the
   * sidebar; null when unpinned. The timestamp also encodes recency for
   * default sort order (newest first).
   */
  pinnedAt: string | null;
  /**
   * ISO8601 timestamp set when the user hides this worktree from the
   * sidebar; null when visible. Hidden worktrees surface only in the
   * project's "Archived worktrees" list. Hiding clears `pinnedAt` server-side.
   */
  hiddenAt: string | null;
  /** Fractional display-order rank among a project's worktrees (F9). Optional for legacy/test fixtures predating this field. */
  sortOrder?: number;
  /**
   * Id of the worktree's main (isMain === true) agent session. Present on
   * create so the JSON create flow can upload + send its first turn to the
   * main agent. Null for legacy/edge records with no main session.
   */
  mainSessionId?: string | null;
  /** True when LSP features (code navigation, outline) are enabled for this worktree.
   *  Always emitted by the daemon (defaults to false). */
  lspEnabled: boolean;
  /** Worktree permission choice (defaults to "inherit"). */
  permissionChoice?: PermissionChoice;
  /** Set to true in POST /worktrees when clamped by the calling agent. */
  permissionClamped?: boolean;
}

/**
 * File-browsing scope. "worktree" hits /worktrees/:id/... (git-aware);
 * "project" hits /projects/:id/... (plain files in the project base dir, used
 * by direct sessions which have no worktree). "vibe" hits /vibes/:id/... (the
 * Vibe's working folder: tree, files, stat and resolve-link only; no git).
 */
export type FileScope = "worktree" | "project" | "vibe";

/** `POST /:scope/:id/media-tickets` — mirrors `rust/vst-types/src/rest/media.rs`. */
export interface MediaTicketRequest {
  path: string;
  absolute?: boolean;
}
export interface MediaTicketResponse {
  url: string;
  expiresAt: string;
}

export type SessionType = "agent" | "terminal";

/**
 * `waiting_for_human` (idle-after-having-worked, R3) is wired up daemon-side
 * as of .vibekit/feature-plans/wip/agent-interaction-workspaces/03-interaction-states —
 * real `session:state` events carry this value, not just the dev-only
 * state-simulation panel (components/dev/DevStatePanel.tsx).
 *
 * PR outcome is a separate, orthogonal axis (`Session.pr`, see `PrStatus`
 * below) — it is no longer folded into this lifecycle union. See
 * .vibekit/feature-plans/wip/pr-status-axis for the split.
 */
export type SessionState =
  | "not_started"
  | "working"
  | "idle"
  | "waiting_for_human"
  | "done"
  | "exited"
  | "drafting";

/**
 * Execution channel (mirror of daemon `Channel`). `json` = structured JSON
 * agent chat (ChatPane) instead of a TTY (TerminalPane).
 */
export type Channel = "tmux" | "pty" | "json";

export interface Session {
  id: string;
  /** Worktree this session belongs to; null for direct sessions. */
  worktreeId: string | null;
  /** Project this session belongs to. null for global drafts and Vibe chats. */
  projectId: string | null;
  /** Vibe this session belongs to; null/absent for project sessions and global drafts. */
  vibeId?: string | null;
  modeId: string | null;
  /** Icon key of the mode, snapshotted by the daemon at session creation so it
   *  outlives the mode being edited or deleted. Absent on drafts and on sessions
   *  whose mode was already gone before the snapshot existed. */
  modeIcon?: string | null;
  type: SessionType;
  /** User-set display name. null/absent when using the computed default label
   *  — see `sessionLabel()` in `@/lib/sessionLabel`, which every renderer
   *  calls instead of a stored `label` field (removed: it duplicated `name`
   *  and could go stale independently of it). */
  name?: string | null;
  /** True for a worktree's single main agent session (non-closable). Replaces the old `slot === "m"` check. */
  isMain: boolean;
  state: SessionState;
  /** Why the session is `exited` (e.g. "killed by signal 15 (TERM)"); only
   *  present when `state === "exited"` and the daemon recorded a reason. */
  stateReason?: string | null;
  lifecycleState: SessionState;
  tmuxName: string;
  useTmux?: boolean;
  /** Execution channel; absent on legacy rows (treat as tmux/pty). */
  channel?: Channel;
  /** Account the session runs under (mirror of `SessionRecord.account_id`).
   *  null/absent = the CLI's System login. Carried on the `session:created`
   *  snapshot too (the snapshot is a `Session`). */
  accountId?: string | null;
  createdAt: string;
  /** When set, the session is pinned to the top of its sidebar group. */
  pinnedAt?: string | null;
  /** Fractional display-order rank within its scope (worktree, or project's direct sessions). Optional for legacy/test fixtures predating this field. */
  sortOrder?: number;
  /** How `name` was set — "auto" (heuristic), "user" (explicit rename) or
   *  "agent" (set by the agent via `vst agent name`). Informational/UI only. */
  nameSource?: "auto" | "user" | "agent" | null;
  /** Set once a reset (POST .../reset) archives this session; null/absent ≡ live/normal session. */
  archivedAt?: string | null;
  /** Handoff summary written during a `reset --handoff`. Only ever set on an archived row. */
  handoffSummary?: string | null;
  /** What the reset/switch that archived this session carried into its replacement.
   *  Only set on an archived row; absent on rows archived before it was recorded. */
  carryOver?: CarryOver | null;
  /** SessionId this session was spawned from, or null (agent-interaction-
   *  workspaces/04-workspaces Phase 4). Write-once, set at creation. */
  parentSessionId?: string | null;
  /** Set once a reset archives this session — the replacement session's id.
   *  Distinct from `archivedAt` (`/done` also sets that; only a reset sets
   *  this). */
  supersededBy?: string | null;
  /** VCS outcome axis — orthogonal to `state`/`lifecycleState` (mirrors
   *  daemon `SessionRecord.pr`). Absent ≡ never checked (e.g. legacy/test
   *  fixtures); REST (`sessions.ts`'s `serializeSession`) always sends an
   *  explicit `null` when there's no PR yet, matching `parentSessionId`. */
  pr?: PrStatus | null;
  /** Raw draft prompt while the session is in the `"drafting"` lifecycle
   *  state. Cleared (null) once the draft is started. */
  draftPrompt?: string | null;
  /** Draft config while the session is `"drafting"` (see `DraftConfig`).
   *  Cleared (null) once the draft is started. */
  draftConfig?: DraftConfig | null;
  /** ISO time of the session's last visible activity (daemon-pushed via
   *  `session:activity`, throttled to one push per 5 s). null/absent = never
   *  seen since upgrade — fall back to `createdAt`. */
  lastActivityAt?: string | null;
  /** First plain-text line of the Rich Chat agent's latest message (<= 200
   *  chars). null or "" = no line. */
  lastLine?: string | null;
  /** Tool call the Rich Chat agent most recently made (kept until the next
   *  one). Absent for terminal agents. `name` is a canonical (Claude) tool
   *  name; `detail` is a basename / first command word / MCP server. */
  lastTool?: ToolActivity | null;
  /** Number of pending approval requests for this session. */
  pendingApprovals?: number;
  /** Set to true in POST /sessions when clamped by the calling agent. */
  permissionClamped?: boolean;
  /** Scope-relative working directory (`""` = scope root; Vibe chats always `""`). */
  dir?: string;
  /** Harness identifier (`null` for terminals, blank drafts, or legacy rows). */
  cli?: CliId | null;
  /** Model override chosen for this session. */
  modelOverride?: string | null;
  /** ISO8601 — last time an agent turn ended. */
  lastTurnEndedAt?: string | null;
  /** ISO8601 — last time the user viewed this session. */
  lastViewedAt?: string | null;
}

export interface ToolActivity {
  name: string;
  detail?: string | null;
}

/**
 * Config captured while a session is a draft (`state: "drafting"`), mirroring
 * the daemon `DraftConfig` (`daemon/src/types.ts`). `projectId` and
 * `worktreeId` are on the `SessionRecord`, not duplicated here.
 */
export interface DraftConfig {
  entryPoint: "worktree" | "direct" | "tab" | "global" | "vibe";
  vibeId?: string | null;
  modeId?: string;
  cli?: CliId;
  model?: string;
  dir?: string;
  channel?: "tmux" | "pty" | "json";
  /** True when `channel` reflects an explicit user choice (not a scaffold or
   *  autosave echo) — the mode-follow effect only overrides the channel when
   *  this is absent (plan Decision 5/B1). */
  channelExplicit?: boolean;
  // worktree / global-with-worktree
  worktreeChoice?: "new" | "existing";
  existingWorktreeId?: string;
  branch?: string;
  baseBranch?: string;
  useTmux?: boolean;
  // global entry point
  useWorktree?: boolean;
  /** Account this draft will start under (mirror of `DraftConfig.account_id`);
   *  absent = the CLI's default/System login. Stamped onto the session at
   *  promotion. */
  accountId?: string;
  /** Permission choice captured on the draft. */
  permissionChoice?: PermissionChoice;
  /** Optional space to auto-join when promoted. */
  spaceId?: string;
}

/** `POST /sessions/:id/start` success (mirror of `StartDraftResult`). */
export interface StartDraftResult {
  ok: true;
  worktreeId?: string;
  worktree?: Worktree;
  /** Account the promoted session runs under; absent/null = System login. */
  accountId?: string | null;
}

/** Body for `POST /sessions` with `state: "drafting"` (create a draft).
 *  Exactly one of `projectId` / `worktreeId` must be present — expressed as a
 *  union so TypeScript rejects a body with neither (the shape that used to be
 *  silently stripped by the daemon's zod union and 400'd at runtime). */
export type CreateDraftSessionBody = {
  type: "agent";
  draftPrompt?: string;
  draftConfig: DraftConfig;
  state?: "drafting";
} & (
  | { target?: "direct"; projectId: string; worktreeId?: never }
  | { target?: "worktree"; worktreeId: string; projectId?: never }
  | { target: "global"; projectId?: never; worktreeId?: never }
);

/** Forge that produced a PR/MR status. Absent on rows written before the field existed. */
export type ForgeProvider = "github" | "gitlab";

/**
 * VCS outcome axis for a session's branch (mirror of daemon `PrStatus`,
 * `daemon/src/types.ts`) — orthogonal to `SessionState` (agent-activity
 * axis). Written exclusively by the daemon's PR poller.
 */
export interface PrStatus {
  state: "none" | "draft" | "open" | "merged" | "closed";
  /** Present iff a PR exists (i.e. `state !== "none"`). */
  number?: number;
  /** Present iff a PR exists (i.e. `state !== "none"`). */
  url?: string;
  /** ISO8601 — when this status was last (successfully or not) checked. */
  checkedAt: string;
  /** Set on `no_credentials`/`error` results; `state` is held, not guessed (R4). */
  error?: string;
  /**
   * The branch the daemon's `prPoller` queried the forge for when it produced
   * this status (D20). `worktreePrStatus` only returns this status when it
   * matches the worktree's CURRENT branch — otherwise a branch switch would
   * show a stale PR colour until the next poll tick.
   */
  prBranch?: string;
  /** Categorized error kind — camelCase from serde. */
  errorKind?: PrErrorKind;
  /**
   * ISO8601 — set when the shown value went stale (the daemon's PR poller
   * failed transiently and is holding the last-known value, `staleSince`).
   * Absent means the value is fresh.
   */
  staleSince?: string;
  /** Forge that owns this status. Absent on older rows. */
  provider?: ForgeProvider;
}

export type PrErrorKind =
  | "no_credentials"
  | "auth"
  | "not_found"
  | "transient"
  /** Remote not on a supported forge (e.g. GitHub Enterprise): permanent, not retried. */
  | "unsupported";

/** Token / cost usage numbers (mirror of daemon `UsageInfo`). */
export interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  totalTokens: number;
  contextWindow?: number;
  costUsd?: number;
  model: string;
}

/** A file attached to a user message (mirror of daemon `Attachment`). */
export interface Attachment {
  id: string;
  name: string;
  path: string;
  size: number;
  mime: string;
}

export type MentionKind = "file" | "agent" | "worktree" | "project";

export interface Mention {
  kind: MentionKind;
  id: string;
  label: string;
}

export type NormalizedEventProvider =
  | "claude"
  | "cursor"
  | "opencode"
  | "agy"
  | "codex"
  | "pi"
  | "omp"
  | "grok";

export type NormalizedEventKind =
  | "session_init"
  | "user"
  | "thinking"
  | "text"
  | "tool_use"
  | "tool_result"
  | "usage"
  | "result"
  | "error"
  | "status"
  | "mode_update"
  | "commands_update"
  | "message_generated"
  | "session_break"
  | "task_signal"
  | "plan"
  | "revert";

/** Whether a forked or reverted chat keeps the harness's own memory, or gets
 *  the earlier chat as a file (mirror of `ChatMemory`). */
export type ChatMemory = "exact" | "approximate";

/** What a `revert` event shows (mirror of `RevertCard`). */
export interface RevertCard {
  revertId: string;
  /** ISO8601 time of the message the chat was reverted to before. */
  revertedTo: string;
  messagesRemoved: number;
  filesReverted: number;
  memory: ChatMemory;
}

/** `POST /sessions/:id/fork` (mirrors `rest/revert.rs`). */
export interface ForkBody {
  turnId: string;
  /** `before` a user message, or `through` an agent reply. */
  include: "before" | "through";
}

export interface ForkResult {
  session: Session;
  /** The message left out of the fork, for its composer. */
  message?: ReturnedMessage;
  memory: ChatMemory;
}

/** A user message handed back to the composer, in wire form. */
export interface ReturnedMessage {
  text: string;
  mentions: Mention[];
  attachments: Attachment[];
}

/** `GET /sessions/:id/revert/preview?turnId=`. */
export interface RevertPreview {
  turnId: string;
  messageText: string;
  messagesRemoved: number;
  memory: ChatMemory;
  files: RevertFile[];
}

/** One row of the Revert or Undo dialog. */
export interface RevertFile {
  /** Root-relative. */
  path: string;
  oldPath?: string;
  /** What the agent did. */
  change: "modified" | "created" | "deleted" | "renamed";
  /** Undo uses only `clean` and `edited`. */
  verdict: "clean" | "keeps_others" | "unknown" | "conflict" | "edited";
  additions: number;
  deletions: number;
  binary?: true;
}

/** `GET .../revert/diff` and `.../revert/undo/diff`: now (old) and after (new). */
export interface RevertDiff {
  oldText?: string;
  newText?: string;
  omitted?: "binary" | "too_large";
}

/** A ticked row, with the verdict the user saw. */
export interface FileChoice {
  path: string;
  verdict: RevertFile["verdict"];
}

/** A composer draft in draft form. */
export interface DraftContent {
  text: string;
  attachments: Attachment[];
}

/** `POST /sessions/:id/revert`; `files: []` leaves every file as it is. */
export interface RevertBody {
  turnId: string;
  files: FileChoice[];
  replacedDraft?: DraftContent;
}

export interface RevertResult {
  revertId: string;
  message: ReturnedMessage;
  memory: ChatMemory;
  filesReverted: number;
}

/** `GET /sessions/:id/revert/undo/preview`. */
export interface UndoPreview {
  revertId: string;
  messagesRestored: number;
  files: RevertFile[];
  message: ReturnedMessage;
  replacedDraft?: DraftContent;
}

/** `POST /sessions/:id/revert/undo`. */
export interface UndoBody {
  revertId: string;
  files: FileChoice[];
}

export interface UndoResult {
  ok: boolean;
}

export type SessionBreakKind = "reset" | "switch";

/** How much of the previous chat a reset/switch carries (mirror of `CarryOver`).
 *  `native` = the CLI resumes its own conversation on the new account (no
 *  summary text); see `rust/vst-types/src/domain.rs` (`CarryOver::Native`). */
export type CarryOver = "none" | "summary" | "transcript" | "native";

/** How a reset treats a running turn. */
export type WhenBusy = "stop" | "wait";

/** What a reset does with messages queued behind the running turn. */
export type QueuedPolicy = "carry" | "drop";

/** Response from POST /sessions/:id/reset/cancel. */
export interface CancelResetResult {
  ok: true;
  /** False when no reset is in flight or it already passed its point of no return. */
  cancelled: boolean;
}

/** How an account switch handed the conversation over (mirror of
 *  `AccountSwitchInfo` in `rust/vst-types/src/rest/sessions.rs`). `native` =
 *  the CLI resumes its own conversation on the new account; `transcript` = the
 *  visible rows were copied; `fresh` = nothing was carried. */
export interface AccountSwitchInfo {
  fromAccountId: string | null;
  toAccountId: string | null;
  handover: "native" | "transcript" | "fresh";
}

/** `PATCH /sessions/:id/mode` request body. */
export interface PatchSessionModeBody {
  modeId: string | null;
}

/** `PATCH /sessions/:id/mode` response. */
export interface PatchSessionModeResult {
  ok: true;
  session: Session;
  appliesOnNextSpawn: boolean;
}

/** `PATCH /sessions/:id/parent` request body. */
export interface PatchSessionParentBody {
  parentSessionId: string | null;
}

/** `PATCH /sessions/:id/parent` response. */
export interface PatchSessionParentResult {
  ok: true;
  session: Session;
}

/** `POST /sessions/:id/undone` response. */
export interface SessionUndoneResponse {
  ok: boolean;
  session: Session;
}

/**
 * Record of an agent that another agent spawned (`GET /sessions/:id/spawns`), kept after the child session is
 * deleted.
 *
 * Who spawned it, when and where is fixed at creation (sessionId, spawnedBy, spawnedAt, createdNewWorktree,
 * projectId, vibeId, worktreeId). The other fields follow the live session until endedAt is set.
 */
export interface SpawnRecord {
  sessionId: string;
  /** The creator; never changes on detach / re-parent. */
  spawnedBy: string;
  /** ISO8601. */
  spawnedAt: string;
  name: string | null;
  nameSource: "auto" | "user" | "agent" | null;
  modeIcon: string | null;
  cli: CliId | null;
  channel: Channel | null;
  isMain: boolean;
  projectId: string | null;
  vibeId: string | null;
  worktreeId: string | null;
  dir: string | null;
  worktreeName: string | null;
  branch: string | null;
  /** Replacement session after a reset / switch. */
  supersededBy: string | null;
  createdNewWorktree: boolean;
  /** Set once the session row is gone. ISO8601. */
  endedAt: string | null;
}

/** `GET /sessions/:id/spawns` response, `spawnedAt` ascending. */
export interface SpawnsResponse {
  spawns: SpawnRecord[];
}

/** `POST /sessions/:id/viewed` response. */
export interface SessionViewedResponse {
  ok: boolean;
  lastViewedAt: string;
}

/** How `POST /open` should handle a path inside an existing project or worktree. */
export type OpenAs = "auto" | "folder" | "project";

/** `POST /open` request body. */
export interface OpenBody {
  path: string;
  forceCreate?: boolean;
  as?: OpenAs;
}

/** `POST /open` success response. */
export interface OpenResult {
  projectId: string;
  isGit: boolean;
  worktreeId?: string;
  dir?: string;
}

/** `409 open_choice_needed` payload when `as = "auto"` matches a containing project or worktree. */
export interface OpenChoiceNeeded {
  error: string;
  projectId: string;
  projectName: string;
  worktreeId?: string;
  dir: string;
  submodule: boolean;
}

/** Body for `POST /sessions/:id/reset` (mirror of `ResetBody`). */
export interface ResetBody {
  handoff?: boolean;
  prompt?: string;
  handoffText?: string;
  modeId?: string;
  cli?: CliId;
  model?: string;
  channel?: "json" | "tmux";
  carryOver?: CarryOver;
  whenBusy?: WhenBusy;
  queued?: QueuedPolicy;
  /** Explicit account pick (an account id, its label, or `"system"`); omitted
   *  = keep the session's stored account (or the new CLI's default when
   *  `modeId` changes the CLI). */
  accountId?: string;
}

/** Response from `POST /sessions/:id/reset` (mirror of `ResetResult`). */
export interface ResetResult {
  ok: true;
  archivedSessionId: string;
  newSessionId: string;
  carryOver: CarryOver;
  breakKind?: SessionBreakKind;
  /** Present when the reset was an explicit account switch. */
  accountSwitch?: AccountSwitchInfo;
}

/** Normalized non-text (or text-in-a-mixed-array) content block (mirror of daemon `NormalizedContentBlock`). */
export interface NormalizedContentBlock {
  type: "text" | "image" | "audio" | "resource" | "resource_link";
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  name?: string;
}

/** A structured file-edit diff (mirror of daemon `ToolDiff`). */
export interface ToolDiff {
  path: string;
  oldText?: string;
  newText: string;
  /** 1-based line number of this hunk's first line in the ORIGINAL old file.
   *  Absent for an untrimmed diff (whole file / small snippet / Write), which
   *  starts at line 1 — `diffLinesToHunks` supplies that fallback. */
  oldStart?: number;
  /** 1-based line number of this hunk's first line in the ORIGINAL new file. */
  newStart?: number;
}

/** ACP `ToolKind` union, verbatim (mirror of daemon `AcpToolKind`). */
export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

/** One normalized chat event (mirror of daemon `NormalizedEvent`). */
export interface NormalizedEvent {
  id: string;
  sessionId: string;
  ts: string;
  provider: NormalizedEventProvider;
  kind: NormalizedEventKind;
  role?: "user" | "assistant";
  text?: string;
  toolName?: string;
  toolId?: string;
  toolInput?: unknown;
  toolResult?: { content?: string; isError?: boolean };
  usage?: UsageInfo;
  model?: string;
  turnId?: string;
  attachments?: Attachment[];
  mentions?: Mention[];
  /** `user` only, old transcript rows — read-only `review` record; new turns carry `comments`. */
  review?: ReviewRecord;
  /** `user` only: the comment threads' messages this turn carried (`SentComments`, docs/COMMENTS.md). */
  comments?: SentComments;
  /** user only: the sender's `clientMessageId` for this turn (echo); absent when none was sent. */
  clientMessageId?: string;
  /** Marks a superseding `user` event from editing a queued turn (last wins). */
  edited?: boolean;
  /** Marks a superseding `user` event for a queued turn cancelled before it ran —
   *  kept in history but never processed by the agent (last wins). */
  cancelled?: boolean;
  /** True when this event was truncated away by a fork (R3.4) — filtered on render
   *  as a client-side guard; the daemon already excludes superseded rows from replay. */
  superseded?: boolean;
  agentChatId?: string;
  /** Durable monotonic pagination cursor assigned by the daemon at persist. */
  logSeq?: number;
  /** Non-text (or mixed) content blocks from `agent_message_chunk`/`agent_thought_chunk`. */
  blocks?: NormalizedContentBlock[];
  /** Structured file-edit diffs from `tool_call`/`tool_call_update.content`. */
  toolDiffs?: ToolDiff[];
  /** `tool_call`/`tool_call_update.locations`. */
  toolLocations?: { path: string; line?: number }[];
  /** `tool_call`/`tool_call_update.kind`, structural. */
  toolKind?: AcpToolKind;
  /** ACP `ToolCallStatus`, mirrored on `tool_use`/`tool_result` events. */
  toolStatus?: "pending" | "in_progress" | "completed" | "failed";
  /** `mode_update` only — the new `currentModeId`. */
  modeId?: string;
  /** `commands_update` only — the available slash commands. */
  commands?: Command[];
  /** `message_generated` only — the child session that changed state. */
  subagentId?: string;
  /** `message_generated` only — display name of the child session. */
  subagentName?: string;
  /** `message_generated` only — lifecycle state the child transitioned to. */
  subagentState?: string;
  /** True when this is a daemon-synthesized notice turn (subagent-ux-v2) — UI must not render as a human bubble. */
  silent?: boolean;
  /** `session_break` only — "reset" | "switch". */
  breakKind?: SessionBreakKind;
  /** `session_break` only — CLI of the session being replaced. */
  fromProvider?: string;
  /** `session_break` only — CLI of the replacement session. */
  toProvider?: string;
  /** `session_break` only — how much history was carried (`summary`/`transcript`). */
  carryOver?: CarryOver;
  /** `session_break` only — display name of the mode being replaced. */
  fromMode?: string;
  /** `session_break` only — display name of the replacement mode. */
  toMode?: string;
  /** `session_break` only — display name of the account being replaced. */
  fromAccount?: string;
  /** `session_break` only — display name of the replacement account. */
  toAccount?: string;
  /** Tool events only — tool call id of the subagent this nested event ran under. */
  parentToolUseId?: string;
  /** `task_signal` only — harness-specific task lifecycle payload (claude: whitelisted raw SDK message). Never rendered. */
  taskSignal?: Record<string, unknown>;
  /** `plan` only — the full entry list (empty = cleared). Never rendered; the latest top-level one is `SessionMeta.plan`. */
  planEntries?: PlanEntry[];
  /** `status` only — permission card answer outcome. */
  permission?: PermissionOutcomeLine;
  /** `text` only — the harness's own id of this assistant message. */
  nativeMessageId?: string;
  /** `user` only — the id of the running turn this message was steered into. */
  steeredInto?: string;
  /** `revert` only. */
  revertCard?: RevertCard;
}

/** Background task kinds (mirror of `TaskKind`). `monitor` is reserved. */
export type TaskKind = "command" | "monitor" | "subagent";
/** `stale` = no end signal observed (ended or unknown). */
export type TaskState = "running" | "done" | "failed" | "stopped" | "stale";
export type TaskOutputKind = "file" | "events" | "none";

/** One background task in a `session:tasks` snapshot (mirror of `TaskSummary`). */
export interface TaskSummary {
  id: string;
  toolId: string;
  kind: TaskKind;
  label: string;
  state: TaskState;
  /** Why a task ended (stale/failed/stopped), and — on a `running` row — why it is no longer counted as agent work (hold lapsed). */
  reason?: string;
  startedAt: string;
  endedAt?: string;
  lastActivityAt?: string;
  outputKind: TaskOutputKind;
  outputRev: number;
  outputPath?: string;
  canStop: boolean;
}

/** Body of `GET /api/sessions/:id/tasks/:taskId/output?tail=200` (mirror of `TaskOutput`). */
export interface TaskOutput {
  lines: string[];
  truncated: boolean;
  totalBytes?: number;
  outputKind: TaskOutputKind;
  path?: string;
  /** Subagent only — its final message, once finished. */
  finalText?: string;
}

/** Which catalog a slash command came from (mirror of `CommandGroup`). */
export type CommandGroup = "skill" | "agent";

/** Mirror of `PlanEntryState` in `rust/vst-types/src/plan.rs`. */
export type PlanEntryStatus = "pending" | "in_progress" | "completed" | "cancelled" | "unknown";
export type PlanPriority = "high" | "medium" | "low";
export interface PlanEntry {
  content: string;
  status: PlanEntryStatus;
  priority?: PlanPriority;
}
/** `SessionMeta.plan` (mirror of `SessionPlan`). */
export interface SessionPlan {
  entries: PlanEntry[];
  eventId: string;
  turnId?: string;
  ts: string;
  /** Top-level user turns after this plan row, counted by the daemon (absent on an old daemon). */
  turnsSincePlan?: number;
}

/** Dashboard layout, server-owned (mirror of `vst-types/src/dashboard_layout.rs`). */
export interface DashboardLayoutDoc {
  expandedWorktrees: string[];
  /** Projects whose project-dashboard "Show direct agents" filter is unchecked (never affects Home). */
  hiddenDirectAgentProjects: string[];
  /** Home's "Show direct agents" filter is unchecked: one flag for the whole Home list (never
   *  affects a project dashboard). Absent from an older daemon; read it as `false` (checked). */
  hideDirectAgentsOnHome: boolean;
  revision: number;
  updatedAt: string | null;
  clientId: string | null;
}

/** `PUT /api/dashboard-layout` body (mirror of `PutDashboardLayoutBody`). */
export interface PutDashboardLayoutBody {
  clientId: string;
  expandWorktrees?: string[];
  collapseWorktrees?: string[];
  hideDirectAgentProjects?: string[];
  showDirectAgentProjects?: string[];
  hideDirectAgentsOnHome?: boolean;
}

/** Codes a failed `PUT /dashboard-layout` returns. */
export type DashboardLayoutErrorCode =
  | "bad_client_id"
  | "empty_patch"
  | "conflicting_ids"
  | "too_many_ids"
  | "bad_id"
  | "store_error";

/** A slash command/skill catalog entry (`commands_update`, session meta). */
export interface Command {
  name: string;
  description: string;
  argumentHint?: string;
  /** Set by the daemon (`skill`/`agent`); absent for CLI-native commands. */
  group?: CommandGroup;
}

/**
 * Client-side extension of `Command`: the Composer injects two
 * `"vibe-station"` entries (`/start-fresh`, `/switch`) that never come from
 * the daemon and never get sent as text (plan Decision 10 / requirement 11).
 *
 * `Omit<Command, "group">` (not `Command & …`) because an intersection would
 * narrow `group` back to `CommandGroup` instead of widening it.
 */
export type ComposerCommand = Omit<Command, "group"> & {
  group?: CommandGroup | "vibe-station";
};

export type TurnState = "idle" | "queued" | "thinking" | "responding" | "tool" | "error";

/** Body for POST /sessions/:id/chat (mirror of Rust `ChatBody`). */
export interface ChatBody {
  message: string;
  attachmentIds?: string[];
  queue?: boolean;
  mentions?: Mention[];
  /** Thread ids whose drafts go with this turn. */
  threadIds?: string[];
  clientMessageId?: string;
  /** "Enter is send now": steer when eligible, otherwise interrupt the active
   *  turn and run this turn immediately (mirrors `ChatBody::send_now`). */
  sendNow?: boolean;
}

/** Response from POST /sessions/:id/chat (202). */
export interface SendChatResponse {
  turnId: string;
  queuePosition: number;
  delivery?: "queued" | "steered";
}

/** One session that satisfied GET /sessions/wait (mirror of Rust `WaitMatch`). */
export interface WaitMatch {
  id: string;
  name: string | null;
  /** Lifecycle state snake_case, or "deleted" for a `session:deleted`. */
  state: string;
  /** Tail of the session's output (up to 50 lines); empty when unavailable. */
  outputTail: string;
}

/** Response from GET /sessions/wait (mirror of Rust `WaitResult`). */
export interface WaitResult {
  matched: WaitMatch[];
  timedOut: boolean;
}

/** Response from POST /sessions/:id/chat/queue/:turnId/edit (queue-controls). */
export interface BeginEditResponse {
  turnId: string;
  /** Raw user text to prefill the inline editor. */
  message: string;
  /** Full attachment records to restore as chips in the editor. */
  attachments: Attachment[];
  /** Original queue index (informational). */
  queueIndex: number;
  mentions?: Mention[];
  /** The comments the queued turn carries. */
  comments?: SentComments;
}

/** Response from POST /sessions/:id/attachments (201). */
export interface UploadAttachmentsResponse {
  attachments: Attachment[];
}

/** Response from GET /sessions/:id/transcript (full or `since` delta). */
export interface TranscriptResponse {
  events: NormalizedEvent[];
}

/**
 * A bounded transcript window + keyset cursor (tail-N or `beforeSeq` page).
 * `oldestSeq` is the `logSeq` of the first event; `hasMore` is true when older
 * rows exist before it (R2.1/R2.2).
 */
export interface TranscriptPage {
  events: NormalizedEvent[];
  oldestSeq?: number;
  hasMore: boolean;
  turnsBefore?: number;
}

/** `GET /sessions/:id/transcript?since=` page: rows strictly newer than the
 *  cursor, oldest first. `nextSeq` is the last row read; `hasMore` is true when
 *  newer rows exist after it. */
export interface TranscriptSincePage {
  events: NormalizedEvent[];
  nextSeq?: number;
  hasMore: boolean;
}

export type TranscriptSearchScope = "messages" | "all";

export interface SnippetSegment {
  text: string;
  hit?: boolean;
}

export interface TranscriptSearchMatch {
  seq: number;
  turnId?: string;
  // 1-based turn number; 0 = before the first turn.
  turnIndex: number;
  kind: "user" | "text" | "thinking" | "tool_use" | "tool_result";
  occurrence: number;
  ts?: string;
  snippet?: SnippetSegment[];
}

export interface TranscriptSearchPage {
  query: string;
  // Matches after the request cursor (all when none), capped; not just this page.
  total: number;
  totalCapped: boolean;
  matches: TranscriptSearchMatch[];
  nextCursor?: string;
  indexedThroughSeq?: number;
  backfilling: boolean;
  turnCount: number;
}

export interface TranscriptAroundPage {
  events: NormalizedEvent[];
  oldestSeq?: number;
  hasMore: boolean;
  turnsBefore: number;
}

export interface TranscriptOutlineCounts { tools: number; edits: number; errors: number }
/** One turn of an outline window (`GET /sessions/:id/transcript/outline/window`). */
export interface TranscriptOutlineTurn {
  seq: number; turnKey: string; label: string; ts?: string;
  counts: TranscriptOutlineCounts;
}
/** `GET /sessions/:id/transcript/outline`: fixed-size bucketed counts, whatever the chat length. */
export interface TranscriptOutlineSummary {
  ready: boolean; totalTurns: number; revision: string; bucketSize: number;
  tools: number[]; edits: number[]; errors: number[];
}
export interface TranscriptOutlineWindow {
  ready: boolean; totalTurns: number; revision: string; from: number;
  turns: TranscriptOutlineTurn[];
}

/** Cross-harness session meta feeding the status bar (mirror of daemon `SessionMeta`). */
export interface SessionMeta {
  sessionId: string;
  channel: Channel;
  modeId?: string;
  modeName?: string;
  cli: CliId;
  model?: string;
  turnState: TurnState;
  queueDepth: number;
  /** Runnable queued turnIds in FIFO order (per-turn badge + affordances). */
  queuedTurnIds: string[];
  /** turnIds withdrawn into the editing hold (drives the "editing" bubble). */
  editingTurnIds: string[];
  /** Live text/attachments for each queued or held (editing) turn — the daemon's
   *  source of truth while the turn hasn't run yet (its transcript event doesn't
   *  exist until it does). Optional only because mock.ts / an older daemon may
   *  omit it — a real daemon always sends it. */
  queuedTurns?: Array<{ turnId: string; message: string; attachments?: Attachment[]; mentions?: Mention[]; comments?: SentComments; clientMessageId?: string }>;
  usage?: UsageInfo;
  /** Absolute working directory for the session (worktree or project root). */
  cwd?: string;
  /** True when the connection supports mid-turn steering (`_session/steering`). */
  canSteer?: boolean;
  /** Latest `commands_update` catalog for this session, if any (full-replace). */
  commands?: Command[];
  /** Latest top-level plan since the newest session break (derived from the `plan` rows; absent = none/cleared). */
  plan?: SessionPlan;
  /** Populated while a notice slot is pending or running (subagent-ux-v2).
   *  `running: true` while the notice LLM turn is active. */
  noticeSlot?: { children: Record<string, string>; running: boolean };
  /** The currently active turn id, if any. */
  activeTurnId?: string;
  /** True when the user has explicitly overridden the mode's default model via
   *  the model switcher. When true the status bar renders the mode label as
   *  "via <mode>" to signal the active model no longer matches the mode's
   *  configured default. Absent (falsy) when the mode's default model is in
   *  use. */
  modelOverridden?: boolean;
  /** Pending scheduled messages for this session, from daemon's `scheduled_messages` table. */
  scheduledSends?: ScheduledPendingMessage[];
  /** turnIds that were fired from scheduled sends — used to badge those messages in the transcript. */
  scheduledTurnIds?: string[];
  /** Scheduled sends the daemon failed to deliver. Same semantics as `scheduledSends`:
   *  a present array (even empty) is authoritative; null/absent means "not carried". */
  scheduledFailed?: ScheduledFailedMessage[];
  /** What can be reverted; absent = this daemon takes no file checkpoints. */
  revert?: RevertMeta;
  /** Whether this chat's memory is the harness's own. */
  chatMemory?: ChatMemory;
}

/** `SessionMeta.revert` (mirror of `RevertMeta`). */
export interface RevertMeta {
  /** Messages with `logSeq >= fromSeq` can be reverted to; absent = none can. */
  fromSeq?: number;
  /** Why older messages cannot. */
  offReason?: "folder_too_large" | "git_missing" | "timed_out" | "failed" | "interrupted" | "older_chat";
  /** The revert that can still be undone. */
  undoRevertId?: string;
}

/** A scheduled send waiting for its time. */
export interface ScheduledPendingMessage {
  id: string;
  message: string;
  attachments?: Attachment[];
  fireAt: string; // ISO-8601 UTC
  /** `"tmux"` for a Terminal agent's schedule, `"json"` for Rich Chat; absent = legacy (json). */
  channel?: ScheduledChannel;
  /** `scheduled` = waiting for its time; `waiting` = due, held until the Terminal
   *  agent is ready; `pasting` = being pasted now. Absent = `scheduled`. */
  phase?: ScheduledPhase;
  /** Number of review comments attached, only when there are any. */
  commentCount?: number;
  /** `"immediate"` rows are part of an immediate send, not a schedule; absent = `"schedule"`. */
  origin?: ScheduledOrigin;
}

export type ScheduledChannel = "json" | "tmux";
export type ScheduledPhase = "scheduled" | "waiting" | "pasting";
export type ScheduledOrigin = "schedule" | "immediate";

/** Why a scheduled delivery failed (`failureKind`); absent on a legacy failure. */
export type ScheduledFailureKind =
  | "timed_out"
  | "agent_exited"
  | "archived"
  | "restarted_mid_paste"
  | "channel_unsupported"
  | "error";

/** A scheduled send that failed to deliver; the user can retry or dismiss it. */
export interface ScheduledFailedMessage {
  id: string;
  message: string;
  attachments?: Attachment[];
  fireAt: string; // ISO-8601 UTC
  /** Human-readable reason from the daemon — shown as-is. */
  failureReason: string;
  /** Machine-readable kind, so the UI never string-matches `failureReason`. */
  failureKind?: ScheduledFailureKind;
  channel?: ScheduledChannel;
  origin?: ScheduledOrigin;
  /** Comments the row still holds (a failed row keeps them for Retry). */
  commentCount?: number;
}

/** A Terminal scheduled message pasted recently ("pasted at 3:00 PM"). */
export interface ScheduledSentMessage {
  id: string;
  message: string;
  fireAt: string; // ISO-8601 UTC
  sentAt: string; // ISO-8601 UTC
  channel?: ScheduledChannel;
  origin?: ScheduledOrigin;
}

/** `GET /sessions/:id/schedule` — a session's whole scheduled-send state. */
export interface ScheduleSnapshot {
  scheduledSends: ScheduledPendingMessage[];
  scheduledFailed: ScheduledFailedMessage[];
  scheduledSent: ScheduledSentMessage[];
}

/** Dynamic CLI id strings — canonical list from GET /supported-clis */
export type CliId = string;

export interface SupportedCli {
  id: string;
  defaultModel: string;
  /** Whether this CLI can run the JSON agent-chat channel. */
  supportsJson: boolean;
  /** Whether a scheduled message can be delivered into this CLI's Terminal (tmux)
   *  pane (its plugin's `terminal_delivery()` is set). */
  supportsTerminalDelivery: boolean;
  /** Review comments can be sent to a Terminal agent of this CLI (`terminal_delivery()` is
   *  set and its paste is multi-line safe). */
  supportsTerminalComments: boolean;
  /**
   * Whether this CLI ships a native-history importer — i.e. a terminal→JSON
   * switch can backfill the terminal-phase turns into the JSON view. When
   * false (cursor), the toggle still works but returns lossily: those turns
   * won't appear in JSON chat, though the agent still has them via --resume.
   */
  importsNativeHistory: boolean;
  /**
   * Whether a Rich Chat session for this CLI can actually resume its
   * conversation when toggled to the Terminal channel. `false` (cursor) means
   * the toggle still works but always starts a fresh terminal conversation —
   * the CLI's ACP session state lives somewhere its own `--resume` can't reach.
   */
  supportsJsonToTerminalResume: boolean;
  /** True when the CLI executable was found on PATH (OOBE detection). */
  detected: boolean;
  /**
   * The mode names a bundle-creation call for this CLI would use. Lets the
   * client compute how many bundle modes are missing by comparing against the
   * current mode list.
   */
  starterBundleNames: string[];
  /**
   * True when this CLI's only existing bundle mode is its generic fallback —
   * drives a warning banner (model discovery didn't succeed for the named
   * bundle).
   */
  usingFallbackOnly: boolean;
  /** This CLI's effective default channel (override-aware; plan Decision 5/B2). */
  defaultChannel: Channel;
  /**
   * True when `defaultChannel` reflects a user override (not the plugin's
   * hardwired default) — lets the Settings UI label the plugin-default option
   * distinctly from an explicit override (round-2 m3).
   */
  defaultChannelOverridden: boolean;
  /**
   * Whether this CLI supports named accounts (mirror of `SupportedCli.
   * supportsAccounts`, R3: the UI reads this data, never a harness name).
   * OPTIONAL in TS — absent means `false` (fixtures/tests written before the
   * field existed); the server always sends it.
   */
  supportsAccounts?: boolean;
  /**
   * How an account switch hands the conversation over (mirror of
   * `SupportedCli.accountSwitch`). OPTIONAL in TS — absent means `"none"`.
   * `none` iff `supportsAccounts` is false.
   */
  accountSwitch?: "native" | "transcript" | "none";
  /** The plugin's reason when `supportsAccounts` is false (shown in Settings). */
  accountsNote?: string | null;
  /** Folder-field copy for the add-account dialog (mirror of
   *  `SupportedCli.accountLink`). Null/absent when `supportsAccounts` is false. */
  accountLink?: AccountLink | null;
  /** Install guidance from the daemon's hint table; present only when `detected` is false. */
  installHint?: DoctorHintDto | null;
  /** Reason Ask is unsupported on Rich Chat (`json`), or null/absent when supported. */
  askUnsupportedJson?: string | null;
  /** Reason Ask is unsupported on Terminal (`tmux`), or null/absent when supported. */
  askUnsupportedTmux?: string | null;
  /** What Ask does not cover on Rich Chat when it is supported but partial; absent when complete. */
  askCaveatJson?: string | null;
  /** Same for Terminal. */
  askCaveatTmux?: string | null;
}

/** Response from GET /api/oobe/state. */
export interface OobeState {
  completed: boolean;
  currentStep: 1 | 2 | 3;
  defaultProjectsDir: string;
  /** Resolved `~/.vibe-station` path — where the daemon's own config/data
   *  lives, and where any project's worktrees actually get created,
   *  independent of the chosen projects directory. */
  vstHome: string;
}

export type DoctorCheckStatus = "ok" | "warn" | "error" | "timeout";
export type DoctorCheckGroup = "required" | "agent_cli" | "optional" | "diagnostic" | "feature";

export interface DoctorCheckDto {
  name: string;
  status: DoctorCheckStatus;
  required: boolean;
  group: DoctorCheckGroup;
  message: string;
  resolvedPath: string | null;
  /** Host-OS command (back-compat); `hint` is the structured form. */
  installHint: string | null;
  /** Structured corrective hint from the daemon's hint table. Absent/null on
   *  OK checks, checks with no hint, and pre-upgrade daemons. */
  hint?: DoctorHintDto | null;
  /** Per-item rows for list-style checks (orphan worktrees / sessions). */
  items?: DoctorItemDto[];
}

export type HintOs = "macos" | "linux" | "windows" | "any";
export type DoctorAction = "forget" | "kill" | "retry";

export interface HintCommandDto {
  os: HintOs;
  command: string;
}

/** Mirror of `vst-types` `DoctorHintDto` — why + per-OS commands + docs + action. */
export interface DoctorHintDto {
  title: string | null;
  why: string;
  commands: HintCommandDto[];
  docsUrl: string | null;
  action: DoctorAction | null;
}

/** One row of a list-style doctor check (e.g. a single orphan worktree). */
export interface DoctorItemDto {
  id: string;
  label: string;
  path: string | null;
  /** Copyable CLI equivalent of `action`. */
  command: string;
  action: DoctorAction;
}

/** Response from GET /api/doctor. */
export interface DoctorReport {
  hardOk: boolean;
  ok: boolean;
  /** True when no Feature-group check has status "error". */
  featureOk: boolean;
  hostOs: string;
  hostname: string;
  checkedAt: string;
  checks: DoctorCheckDto[];
}

/** Response from POST /api/modes/:cli/starter-bundle. */
export interface StarterBundleResult {
  created: Mode[];
  alreadyPresent: Mode[];
  skipped: string[];
  usedFallback: boolean;
  alreadyComplete: boolean;
  /** Live model-list fetch failed; nothing was created. */
  modelsError?: string;
}

/** Response from POST /api/oobe/detect-and-bundle. */
export interface DetectAndBundleResult {
  supportedClis: SupportedCli[];
  created: Mode[];
  /** Per-CLI live model-list failures (keyed by CLI id); no starter modes were created for them. */
  modelsErrors?: Record<string, string>;
  /** Fix-it hints for recognised `modelsErrors` (e.g. ENOEXEC); omitted when none. */
  modelsErrorHints?: Record<string, DoctorHintDto>;
}

export interface Mode {
  id: string;
  name: string;
  cli: CliId;
  context: string;
  presetId?: string;
  /** Passed as CLI `--model` / `-m` when set; omitted uses CLI default. */
  model?: string;
  /** Key into the mode-icon asset set (claude|agy|opencode|deepseek|cursor); absent → generic fallback. */
  icon?: string;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  /** Gitignored but listed anyway (ignored dir, entry inside one, or an `alwaysShow` match). Absent = not ignored. */
  ignored?: boolean;
}

export interface SearchMatch {
  line: number;
  pre: string;
  mid: string;
  post: string;
}

export interface SearchFileMatches {
  path: string;
  matches: SearchMatch[];
}

export interface SearchResult {
  files: SearchFileMatches[];
  truncated: boolean;
  totalMatches: number;
}

export interface FileSearchResult {
  files: string[];
  truncated: boolean;
  /** True while the daemon's first walk for this target is running (or in
   *  backoff with no data); `files` is empty then. Absent on older daemons. */
  indexing?: boolean;
}

export interface GutterResult {
  added: number[];
  deleted: number[];
  modified: number[];
}

// --- Harness limits (mirrors rust/vst-types/src/limits.rs) ---

export type LimitStatus =
  | "ok" | "not_installed" | "signed_out" | "no_plan_limits" | "no_data" | "error" | "unsupported";

export interface LimitWindow {
  harness: string;
  windowId: string;
  cadenceMinutes: number | null;
  usedPct: number | null;
  resetsAt: string | null;
  asOf: string;
  status: LimitStatus;
  /** Account this window belongs to (mirror of `LimitWindow.account_id`).
   *  ABSENT = the CLI's System login (so pre-accounts slots keep working). */
  accountId?: string;
  /** Human label for a window the UI can't name from `windowId` (a model-scoped
   *  meter such as "Fable", or a prettified vendor codename). Absent for the
   *  stable claude/codex ids. */
  label?: string | null;
  /** Present only for a dollar-denominated bucket; `usedPct` is still its
   *  percent of the cap. */
  dollars?: LimitDollars | null;
}

/** Dollar amounts of a dollar-based bucket; each field is independently optional. */
export interface LimitDollars {
  limit?: number | null;
  used?: number | null;
  remaining?: number | null;
}

export interface LimitsResult {
  harness: string;
  status: LimitStatus;
  message: string | null;
  asOf: string;
  windows: LimitWindow[];
  /** Account this result belongs to (mirror of `LimitsResult.account_id`).
   *  ABSENT = the CLI's System login. Within one harness the System result is
   *  listed FIRST. */
  accountId?: string;
}

export interface LimitSlotRef {
  harness: string;
  windowId: string;
  /** Account the pinned slot shows (mirror of `LimitSlotRef.account_id`).
   *  ABSENT = the CLI's System login. */
  accountId?: string;
}

export interface LimitsSnapshot {
  host: string;
  slots: [LimitSlotRef, LimitSlotRef];
  harnesses: LimitsResult[];
}

export interface LimitsRefreshResult {
  started: boolean;
  retryAfterSecs: number | null;
  snapshot: LimitsSnapshot;
}

// ── Accounts (mirrors rust/vst-types/src/accounts.rs + rest/accounts.rs) ──

/** How an account authenticates (mirror of `AccountMethod`). */
export type AccountMethod = "system" | "sign_in" | "api_key";

/** Auth state of an account (mirror of `AccountAuth`). Decided ONLY by the
 *  plugin's identity command (`signed_in == Some(false)`), never by a limits
 *  read alone. */
export type AccountAuth = "signed_in" | "signed_out" | "unknown";

/** "This account hit a limit" (mirror of `AccountLimited`). */
export interface AccountLimited {
  windowId: string;
  resetsAt: string | null;
  source: "poller" | "chat";
}

/** Copy and capability facts for a CLI's account folder field (mirror of
 *  `AccountLink` in `rust/vst-types/src/rest/modes.rs`). The UI shows these
 *  strings; it never branches on the CLI name. */
export interface AccountLink {
  /** Field label, e.g. "Claude config folder" or "XDG root folder". */
  fieldLabel: string;
  /** Helper text under the field (XDG roots warn that gh/git config is hidden);
   *  null = no note. */
  fieldNote: string | null;
  /** Placeholder example, e.g. "~/.claude-work". */
  exampleDir: string;
  /** Display path of the harness's own folder, e.g. "~/.claude"; null = none. */
  systemDir: string | null;
  /** Whether "Use an API key instead" is offered for this CLI. */
  supportsApiKey: boolean;
  /** False (pi/omp): no identity command, so the check button reads "I've signed in". */
  verifiesIdentity: boolean;
  /** The harness's own first-run behaviour in a new folder (shown by the add dialog);
   *  absent/null = none. */
  firstRunNote?: string | null;
}

/** Copyable sign-in steps for a pending or signed-out account (mirror of
 *  `SignInSteps` in `rust/vst-types/src/accounts.rs`). */
export interface SignInSteps {
  /** Copyable shell line, e.g. "CLAUDE_CONFIG_DIR=~/.claude-work claude auth login";
   *  null = no login command. */
  command: string | null;
  /** Plugin sentence replacing step 2's label; null = the default label. */
  hint: string | null;
}

/** Body of `POST /api/accounts/validate-path` and `POST /api/accounts/folder`
 *  (mirror of `AccountFolderBody`). `create` ignores `dir`; `choose` requires it. */
export interface AccountFolderBody {
  cli: string;
  mode: "create" | "choose";
  dir?: string;
  label?: string;
}

/** `POST /api/accounts/validate-path` response (mirror of
 *  `ValidateAccountPathResponse`). Read-only: nothing is created. */
export interface ValidateAccountPathResponse {
  /** Display path (home collapsed to `~`). */
  dir: string;
  exists: boolean;
  isEmpty: boolean;
  /** True when the folder holds the names this harness expects. */
  looksValid: boolean;
}

/** `POST /api/accounts/folder` response (mirror of `AddFolderAccountResponse`). */
export interface AddFolderAccountResponse {
  account: AccountSummary;
  /** Always `!account.pending`. */
  signedIn: boolean;
}

/** One account row as returned by `GET /api/accounts` (mirror of
 *  `AccountSummary`). */
export interface AccountSummary {
  /** `"system"` (virtual, one per CLI) or `"acc_"` + 8 lowercase hex. */
  id: string;
  /** CLI id, e.g. "claude". */
  cli: string;
  /** User-chosen name; null = none. */
  label: string | null;
  /** Server-computed: `label ?? email ?? folder name ?? id`; System => "System login" unless
   *  labelled. */
  displayName: string;
  /** Read via the vendor's own command, never from credential files. */
  email: string | null;
  /** e.g. "Max"; null if unknown. */
  plan: string | null;
  method: AccountMethod;
  auth: AccountAuth;
  /** Exactly one true per CLI. */
  isDefault: boolean;
  limited: AccountLimited | null;
  /** ISO8601; null for the System row. */
  createdAt: string | null;
  /** Display path of the account folder, home collapsed to `~`; null for the
   *  System row. OPTIONAL in TS (the server always sends it). */
  dir?: string | null;
  /** True when vibe-station created the folder, so Remove deletes it; false
   *  for the System row and chosen folders (Remove only forgets them).
   *  OPTIONAL in TS. */
  createdByUs?: boolean;
  /** True while "Waiting for sign-in": never selectable, not counted toward
   *  "2+ accounts". OPTIONAL in TS. */
  pending?: boolean;
  /** Present iff method is `sign_in` and the account is pending or signed out
   *  (System login included). OPTIONAL in TS. */
  signIn?: SignInSteps | null;
}

/** `GET /api/accounts/:cli/:id/usage` (mirror of `AccountUsage`). */
export interface AccountUsage {
  running: { id: string; name: string | null }[];
  pastCount: number;
}

/** `POST /api/accounts` — create an API-key account (mirror of
 *  `CreateApiKeyAccountBody`). `apiKey` is never echoed back by any route. */
export interface CreateApiKeyAccountBody {
  cli: string;
  method: "api_key";
  apiKey: string;
  label: string;
}

/** `POST /api/accounts/sign-in` (mirror of `StartSignInBody`). */
export interface StartSignInBody {
  cli: string;
  /** Worktree that hosts the login Terminal session. */
  worktreeId: string;
  label?: string;
}

/** 202 response from starting a sign-in (mirror of `StartSignInResponse`).
 *  `sessionId` = the Terminal session running the vendor's login command. */
export interface StartSignInResponse {
  attemptId: string;
  accountId: string;
  sessionId: string;
}

/** `POST /api/accounts/sign-in/:attemptId/finish` (mirror of
 *  `FinishSignInBody`); omitted label => email, else id. */
export interface FinishSignInBody {
  label?: string;
}

/** `PATCH /api/accounts/:cli/:id` (mirror of `RenameAccountBody`). */
export interface RenameAccountBody {
  label: string | null;
}

/** `PUT /api/accounts/:cli/default` (mirror of `SetDefaultBody`). */
export interface SetDefaultBody {
  accountId: string;
}

/** `DELETE /api/accounts/:cli/:id` (mirror of `RemoveAccountResponse`). */
export interface RemoveAccountResponse {
  ok: true;
  stoppedSessionIds: string[];
  /** True when the account's folder was deleted (it was created by us).
   *  OPTIONAL in TS: absent on responses from older daemons. */
  folderDeleted?: boolean;
}

/** `account:signin` state (mirror of `SignInState`). */
export type SignInState = "waiting" | "done" | "failed" | "duplicate" | "expired";

/** Machine-readable codes the account routes return beside `error`/`code`
 *  (see "Boundary contracts" in the multi-account plan). */
export type AccountErrorCode =
  | "label_required"
  | "invalid_key"
  | "unknown_cli"
  | "label_taken"
  | "accounts_unsupported"
  | "accounts_storage_failed"
  | "accounts_unavailable"
  | "signin_start_failed"
  | "invalid_method"
  | "worktree_not_found"
  | "attempt_not_found"
  | "attempt_not_done"
  | "duplicate_account"
  | "account_not_found"
  | "cannot_remove_system"
  | "account_signed_out"
  | "account_pending"
  | "account_removed"
  | "account_cli_mismatch"
  | "already_on_account"
  | "handover_failed"
  | "agent_busy"
  | "path_invalid"
  | "folder_not_found"
  | "folder_not_directory"
  | "folder_unreadable"
  | "folder_is_system"
  | "folder_in_accounts_root"
  | "folder_duplicate"
  | "folder_nested"
  | "folder_create_failed";

/** Server-owned composer draft text (mirror of `DraftTextDoc` in `vst-types`).
 *  `revision` 0 with `updatedAt: null` is the "no row yet" shape. */
export interface DraftTextDoc {
  scope: string;
  text: string;
  revision: number;
  updatedAt: string | null;
  clientId: string | null;
}

/** Canonical set of 72 Vibe icon keys (mirrored from `vst-types/src/rest/vibes.rs`). */
export const VIBE_ICON_KEYS = [
  "beep",
  "bolt",
  "cyclo",
  "sprocket",
  "pip",
  "dozer",
  "ziggy",
  "nova",
  "grumble",
  "scholar",
  "tinker",
  "bucket",
  "hexa",
  "oval",
  "telly",
  "waver",
  "rex",
  "dj",
  "sunny",
  "blink",
  "trio",
  "mono",
  "nibbles",
  "tad",
  "bloop",
  "crank",
  "king",
  "sparky",
  "wheely",
  "lumen",
  "chirp",
  "scout",
  "ledger",
  "fizz",
  "boxer",
  "pebble",
  "rusty",
  "dot",
  "hums",
  "quill",
  "orbit",
  "clank",
  "gus",
  "mochi",
  "tank",
  "wiggle",
  "nimbus",
  "pico",
  "cubit",
  "echo",
  "marvin",
  "poppy",
  "gizmo",
  "sage",
  "rocket",
  "patch",
  "bumble",
  "rook",
  "zippy",
  "tock",
  "wren",
  "hal",
  "jolly",
  "fern",
  "rivet",
  "mote",
  "pixel",
  "brr",
  "cosmo",
  "ollie",
  "plonk",
  "remy",
] as const;

export type VibeIconKey = (typeof VIBE_ICON_KEYS)[number];

export interface Vibe {
  id: string;
  name: string;
  icon: string;
  folder: string;
  defaultCli: CliId;
  defaultModeId?: string;
  defaultModel?: string;
  permissionChoice?: PermissionChoice;
  pinnedAt?: string;
  createdAt: string;
  lastActivityAt?: string;
  chatCount: number;
  needsYou: number;
  memoryCount: number;
  folderFileCount: number;
  externalPending?: boolean;
}

export type SpaceMemberKind = "session" | "worktree" | "folder";
export type SpaceBaseKind = "project" | "worktree";

export interface SpaceMember {
  id: string;
  kind: SpaceMemberKind;
  sessionId?: string;
  baseKind?: SpaceBaseKind;
  baseId?: string;
  dir?: string;
  position: number;
  addedAt: string;
  viaRule?: boolean;
  covered?: boolean;
}

export interface Space {
  id: string;
  name: string;
  icon?: string;
  pinnedAt?: string;
  rev: number;
  importKey?: string;
  createdAt: string;
  updatedAt: string;
  members: SpaceMember[];
  needsYou: number;
}

export interface NewSpaceMember {
  kind: string;
  sessionId?: string;
  baseKind?: SpaceBaseKind;
  baseId?: string;
  dir?: string;
}

export interface CreateSpaceBody {
  name: string;
  icon?: string;
  members?: NewSpaceMember[];
  layout?: unknown;
  importKey?: string;
}

export interface PatchSpaceBody {
  name?: string;
  icon?: string | null;
}

export interface AddSpaceMemberResponse {
  member: SpaceMember;
  already?: boolean;
  absorbed: string[];
}

export interface ReorderSpaceMembersBody {
  ids: string[];
}

export interface PinSpaceBody {
  pinned: boolean;
}

export interface CreateVibeBody {
  name: string;
  icon?: string;
  defaultCli: CliId;
  defaultModeId?: string;
  defaultModel?: string;
}

export interface PatchVibeBody {
  name?: string;
  icon?: string;
  defaultCli?: CliId;
  defaultModeId?: string | null;
  defaultModel?: string | null;
}

export interface VibeDeletePreview {
  chatCount: number;
  runningCount: number;
  memory: { entries: number; topics: number };
  folder: { path: string; fileCount: number; isSymlink: boolean };
}

export interface VibeAboutResponse {
  text: string;
  hash: string;
  externalPending?: boolean;
}

export interface MemoryEntry {
  entryId: string;
  text: string;
}

export interface VibeTopicSummary {
  name: string;
  firstLine: string;
}

export interface VibeTopicResponse {
  name: string;
  text: string;
  hash: string;
  externalPending?: boolean;
}

export interface VibeExternalActionBody {
  file: string;
}

/** Machine-readable codes a failed `PUT /draft-texts/:scope` returns. */
export type DraftTextErrorCode = "bad_scope" | "bad_client_id" | "scope_not_found" | "draft_too_large";

export type WSEvent =
  | { type: "devices:changed"; list: DeviceList }
  | {
      type: "session:created";
      sessionId: string;
      /** Null for direct sessions (no worktree). */
      worktreeId: string | null;
      /** Project ID (present for direct sessions); null for global drafts and Vibe chats. */
      projectId?: string | null;
      /** Vibe ID when this session is a Vibe chat. */
      vibeId?: string | null;
      sessionType: SessionType;
      /** Legacy: mode id string when agent; omitted for terminal */
      mode?: string;
      /** Full session row for optimistic UI (daemon v1+) */
      snapshot?: Session;
      /** SessionId this session was spawned from, or null (agent-interaction-
       *  workspaces/04-workspaces Phase 4b). Absent ≡ pre-upgrade daemon —
       *  treat identically to null (skip the auto-insert scan, Phase 4c). */
      parentSessionId?: string | null;
    }
  | {
      type: "session:state";
      sessionId: string;
      state: SessionState;
      reason?: string;
    }
  | {
      type: "vibe:upserted";
      vibe: Vibe;
    }
  | {
      type: "vibe:deleted";
      vibeId: string;
    }
  | {
      type: "vibe:external";
      vibeId: string;
      file: string;
      changedLines: number;
      previous?: string;
    }
  | {
      type: "space:upserted";
      space: Space;
    }
  | {
      type: "space:deleted";
      spaceId: string;
    }
  | {
      type: "space:members";
      spaceId: string;
      rev: number;
      members: SpaceMember[];
    }
  | {
      type: "session:activity";
      sessionId: string;
      lastActivityAt: string;
      /** Absent = unchanged; "" = cleared; else the new line. */
      lastLine?: string | null;
      /** Present only when the tool changed; absent = keep the last one. */
      lastTool?: ToolActivity;
      /** Present when an agent turn just ended (bypasses the 5 s throttle). */
      lastTurnEndedAt?: string;
    }
  | {
      type: "session:viewed";
      sessionId: string;
      lastViewedAt: string;
    }
  | {
      type: "session:opened";
      sessionId: string;
    }
  | {
      type: "session:output";
      sessionId: string;
      chunk: string;
    }
  | {
      type: "session:exited";
      sessionId: string;
      exitCode?: number;
    }
  | {
      type: "session:deleted";
      sessionId: string;
    }
  | {
      type: "session:updated";
      sessionId: string;
      pinnedAt?: string | null;
      /** New execution channel after a live JSON↔terminal toggle (P3, R1.7). */
      channel?: Channel;
      /** After a rename (PATCH .../rename) — `null` means cleared back to the
       *  computed default label. Patching this is sufficient: every renderer
       *  computes the display label from `name` via `sessionLabel()`, so
       *  there is no separate `label` field that needs its own patch. */
      name?: string | null;
      /** Set once a reset (POST .../reset) archives this session. */
      archivedAt?: string | null;
      /** After a reorder (PATCH .../reorder) — the session's new fractional display-order rank. */
      sortOrder?: number;
      /** After a `prPoller.ts` tick updates this session's VCS status (pr-status-axis). */
      pr?: PrStatus | null;
      /** Set on the archived session by a reset — the replacement session's id. */
      supersededBy?: string | null;
      /** Set true when a main-session promotion (DELETE /sessions/:id on the
       *  old main) flips this session to the worktree's new main. */
      isMain?: boolean;
      /** Updated by PATCH /sessions/:id/parent, cleared to null by PATCH /sessions/:id/delink or parent deletion; absent means unchanged. */
      parentSessionId?: string | null;
      /** Set on draft-promotion (draft→real worktree session, POST .../start):
       *  the worktree this drafting session was promoted into. */
      worktreeId?: string;
      /** Set on draft updates (PATCH .../draft): the raw draft prompt. */
      draftPrompt?: string | null;
      /** Set on draft updates (PATCH .../draft): the draft config. */
      draftConfig?: DraftConfig | null;
      /** Updated when mode changes or is cleared (`null` clears it; absent means unchanged). */
      modeId?: string | null;
      /** New modeIcon snapshot when the mode was replaced (null clears it). */
      modeIcon?: string | null;
    }
  | {
      type: "session:error";
      sessionId: string;
      message: string;
      /**
       * Machine-readable classification. Branch on this — never regex-match
       * `message`. "gone" = session genuinely absent; "transient" = attach or
       * stream hiccup, the session may still be alive. Optional for
       * compatibility with a daemon older than this field.
       */
      reason?: "gone" | "transient";
    }
  | {
      type: "session:resumed";
      sessionId: string;
      restoredFromHistory: boolean;
    }
  | {
      /** JSON agent chat: bounded tail-N replay on chat:open (or a `sinceSeq`
       *  delta, in which case the cursor fields are omitted). */
      type: "chat:replay";
      sessionId: string;
      events: NormalizedEvent[];
      /** `logSeq` of the oldest replayed event (keyset cursor for load-earlier). */
      oldestSeq?: number;
      /** True when older rows exist before `oldestSeq`. */
      hasMore?: boolean;
      /** Forward-pagination cursor (socket-cycling fix): `logSeq` of the LAST
       *  event in `events`, set on a bounded `sinceSeq` delta replay. The client
       *  passes it back as the next `sinceSeq` while `hasMore` is true. */
      nextSeq?: number;
      turnsBefore?: number;
    }
  | {
      /** JSON agent chat: one live normalized event. */
      type: "session:message";
      sessionId: string;
      event: NormalizedEvent;
    }
  | {
      /** JSON agent chat: usage/model/turn-state update. */
      type: "session:meta";
      sessionId: string;
      meta: SessionMeta;
    }
  | {
      /** Scheduled-send state changed (scheduled / cancelled / delivered /
       *  failed / retried / dismissed). Carries ONLY the scheduled fields —
       *  each authoritative, `[]` clears — so it can never overwrite live
       *  turn state the way a full `session:meta` snapshot could. */
      type: "session:scheduled";
      sessionId: string;
      scheduledSends: ScheduledPendingMessage[];
      scheduledFailed: ScheduledFailedMessage[];
      scheduledTurnIds: string[];
      /** Recently pasted Terminal rows. ABSENT = keep what you have; `[]` clears. */
      scheduledSent?: ScheduledSentMessage[];
    }
  | {
      /** Full replace-not-diff snapshot of a session's background tasks.
       *  Drop any snapshot whose `rev` is <= the one already held. */
      type: "session:tasks";
      sessionId: string;
      rev: number;
      tasks: TaskSummary[];
    }
  | {
      /** A scope's server-owned draft text changed (`PUT /api/draft-texts/:scope`).
       *  Sent only on a real text change (an empty `text` clears the box).
       *  Drop any event whose `revision` is <= the one already held. */
      type: "draft-text:changed";
      scope: string;
      text: string;
      revision: number;
      updatedAt: string;
      clientId: string | null;
    }
  | {
      /** The server-owned dashboard layout changed (`PUT /api/dashboard-layout` or GC).
       *  Sent only on a real change; keep the highest `revision`, ignore your own `clientId`. */
      type: "dashboard-layout:changed";
      expandedWorktrees: string[];
      hiddenDirectAgentProjects: string[];
      hideDirectAgentsOnHome: boolean;
      revision: number;
      updatedAt: string;
      clientId: string | null;
    }
  | {
      /** JSON agent chat: Revert or Undo changed which rows the chat has. */
      type: "session:history_changed";
      sessionId: string;
      removedTurnIds: string[];
      /** Rows came back: load the chat again. */
      reload: boolean;
    }
  | {
      type: "file:open";
      worktreeId: string;
      path: string;
    }
  | {
      type: "openFiles:changed";
      worktreeId?: string;
      projectId?: string;
      /** Open file tabs: repo-relative, or ABSOLUTE for an out-of-repo artifact. */
      paths: string[];
      /** The UI client that made the change; absent = the CLI. */
      clientId?: string;
    }
  | {
      type: "file:changed";
      worktreeId: string;
      path: string;
    }
  | {
      type: "file:deleted";
      worktreeId: string;
      path: string;
    }
  | {
      type: "tree:changed";
      worktreeId: string;
      path: string;
      kind: "added" | "deleted" | "renamed";
      from?: string;
      to?: string;
    }
  | {
      type: "project:created";
      project: Project;
    }
  | {
      type: "project:deleted";
      projectId: string;
    }
  | {
      type: "project:updated";
      project: Project;
    }
  | {
      type: "worktree:created";
      worktree: Worktree;
    }
  | {
      type: "worktree:deleted";
      worktreeId: string;
    }
  | {
      type: "worktree:updated";
      worktree: Worktree;
    }
  | ({
      type: "session:permissions";
    } & SessionPermissions)
  | {
      type: "worktree:diffstat";
      worktreeId: string;
      insertions: number;
      deletions: number;
      state: DiffStatState;
      rev: number;
      hint?: string;
    }
  | {
      /** Head/base tip changed for a worktree (`vst-diffstat` HeadTracker). Lossy: clients also revalidate. */
      type: "worktree:head";
      worktreeId: string;
      headSha: string | null;
      baseSha: string | null;
      rev: number;
    }
  | {
      /** Broadcast after PUT /user/ordered-lists/:scopeKey (pinned-order-sync).
       *  `scopeKey` is generic; the client syncs "pinned-all" and "projects". */
      type: "orderedList:updated";
      scopeKey: string;
      itemIds: string[];
      updatedAt: string;
    }
  | {
      type: "folder:changed";
      folder: Folder;
    }
  | {
      type: "base:layout";
      baseKind: BaseKind;
      baseId: string;
      dir: string;
      rev: number;
      clientId: string;
    }
  | {
      type: "mode:created";
      mode: Mode;
    }
  | {
      type: "mode:updated";
      mode: Mode;
    }
  | {
      type: "mode:deleted";
      modeId: string;
    }
  | {
      /** Broadcast after a successful `PATCH /settings` (themes/markdown —
       *  narrow payload, never the full `Settings` struct, which carries
       *  tokens). `themeId`/`markdownStyle` are the same camelCase wire shape
       *  as `GET /settings`. Either field may be absent (unchanged). */
      type: "settings:updated";
      themeId?: string;
      markdownStyle?: MarkdownStyle;
      fileScrollMap?: FileScrollMap;
      /** Rich Chat: file/code-change tool entry rows default collapsed when true. */
      compactToolBlocks?: boolean;
      /** Rich Chat: pressing Enter sends immediately (steer or interrupt). */
      enterIsSendNow?: boolean;
    }
  | {
      /** Broadcast after `POST /api/oobe/complete` succeeds. */
      type: "oobe:state-updated";
      completed: boolean;
    }
  | {
      /** Broadcast when cached harness limits or the pinned slots change (full snapshot, replace). */
      type: "limits:updated";
      limits: LimitsSnapshot;
    }
  | {
      /** Account added / renamed / default flipped / auth changed — an upsert
       *  keyed by `(cli, account.id)`. */
      type: "account:updated";
      account: AccountSummary;
    }
  | {
      /** Account removed (its folder is gone; sessions keep their stored id). */
      type: "account:removed";
      cli: string;
      accountId: string;
    }
  | {
      /** The account's "limited" state changed. `limited: null` = cleared;
       *  `accountId: null` = the CLI's System login. */
      type: "account:limited";
      cli: string;
      accountId: string | null;
      limited: AccountLimited | null;
    }
  | {
      /** A sign-in attempt changed state. NOT stored in `useServerStore` — the
       *  dialog consumes it via `api.on("account:signin")`. */
      type: "account:signin";
      attemptId: string;
      cli: string;
      accountId: string;
      state: SignInState;
      email?: string;
      plan?: string;
      /** The vendor's last line, <= 200 chars. */
      message?: string;
    }
  | {
      /** Artifact rows added/changed/moved/missing in a scope (<= 200 per event). */
      type: "artifact:upserted";
      scopeKind: ArtifactScopeKind;
      scopeId: string;
      /** Per-scope counter (resets on daemon restart); client ignores `rev <= last`, refetches when `rev > last + 1`. */
      rev: number;
      rows: ArtifactUpsert[];
    }
  | {
      type: "artifact:removed";
      scopeKind: ArtifactScopeKind;
      scopeId: string;
      rev: number;
      ids: string[];
      reason: ArtifactRemoveReason;
    }
  | {
      /** Comment threads of a scope changed: whole threads (coalesced ~250 ms); refetch on `ws:resync`. */
      type: "comment-threads:changed";
      scopeKind: ArtifactScopeKind;
      scopeId: string;
      upserted: CommentThread[];
      deleted: string[];
    }
  | {
      /** A Terminal comment delivery changed state (global, not subscription-gated). */
      type: "terminal-delivery:updated";
      delivery: TerminalDelivery;
    }
  | {
      /** Agent/CLI browser command routed to the most recently focused Browser pane
       *  (`ServerEvent::BrowserCommand` → `ServerMessage::BrowserCommand`). */
      type: "browser:command";
      requestId: string;
      targetId: string;
      /** Either a typed `BrowserCommandKind` or a command name with `args` beside it. */
      command: BrowserCommandKind | string;
      args?: Record<string, unknown>;
    }
  /** An agent ran `vst browser open`; a window showing the scope takes it (`takeBrowserOpens`). */
  | ({ type: "browser:open" } & BrowserOpen)
  | {
      /** The daemon's event fan-out dropped events: refetch everything loaded. */
      type: "ws:resync";
    }
  | {
      /** Update snapshot events — each carries the whole `UpdateStatus`. */
      type: "update:available" | "update:progress" | "update:installed" | "update:changed";
      status: UpdateStatus;
    }
  | {
      type: "daemon:restarting";
    }
  | {
      type: "pong";
    }
  | {
      /** Synthetic event emitted from the client on initial connect and every
       *  reconnect. Consumers use this to refetch server state — the client's
       *  persisted live caches (e.g. sessionStates) survive cold loads and can
       *  be stale, so we trust the server on every fresh handshake. */
      type: "ws:open";
    }
  | {
      /** The MCP server's status, or apps changed (full snapshot, replace). */
      type: "mcp:changed";
      status: McpStatus;
    }
  | {
      type: "system:error";
      message: string;
    }
  | {
      type: "remote:connected";
      session: AuthSession;
    }
  | {
      type: "remote:disconnected";
      tokenId: string;
      connections: number;
    }
  | {
      /** The daemon's machine identity changed. */
      type: "machine:updated";
      machine: Machine;
    }
  | {
      /** A paired device's identity changed. Carries the full identity: an
       *  omitted field means the row no longer has that value. */
      type: "auth:session_updated";
      tokenId: string;
      client?: ClientInfo;
      label?: string;
      deviceName?: string;
    }
  | {
      /** Sent by POST /open or POST /spaces/:id/open — navigate the UI to this target. */
      type: "navigate";
      projectId?: string;
      worktreeId?: string;
      dir?: string;
      spaceId?: string;
      /** Always true on fresh broadcasts; false on the daemon's
       *  3-second replay (so a newly-spawned window doesn't re-spawn). */
      newWindow: boolean;
    };

// ── Artifacts (mirrors rust/vst-types/src/artifacts.rs + rest/artifacts.rs) ──

export type ArtifactScopeKind = "worktree" | "project" | "vibe";
export type ArtifactKind = "doc" | "image" | "other";
export type ArtifactState = "ok" | "missing";
export type ArtifactAddedVia = "capture" | "cli";
export type ArtifactRemoveReason = "cap" | "removed" | "merged";

export interface ArtifactRow {
  id: string;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  /** Canonical absolute path. */
  path: string;
  /** Repo-relative, or absolute when `!inRepo`. */
  displayPath: string;
  inRepo: boolean;
  kind: ArtifactKind;
  size: number | null;
  state: ArtifactState;
  pinned: boolean;
  editCount: number;
  /** Session ids, newest first, at most 5; an unknown id renders as "deleted agent". */
  writers: string[];
  addedVia: ArtifactAddedVia;
  createdAt: string;
  lastWrittenAt: string;
  /** The session that first wrote it; absent when no agent did. */
  createdBy?: string;
}

/** A row as carried by `artifact:upserted`: `created` is true when new to the list. */
export type ArtifactUpsert = ArtifactRow & { created: boolean };

/** `GET /worktrees/:id/artifacts` and `GET /projects/:id/artifacts`. */
export interface ArtifactListResponse {
  /** Read BEFORE the rows; events with `rev <= rev` are already reflected. */
  rev: number;
  cap: number;
  /** All rows counting toward the cap, hidden included. */
  total: number;
  items: ArtifactRow[];
}

export type ArtifactErrorCode =
  | "ARTIFACT_DENIED"
  | "ARTIFACT_INELIGIBLE"
  | "ARTIFACT_NOT_FOUND"
  | "ARTIFACT_MISSING"
  | "ARTIFACT_UNREADABLE"
  | "ARTIFACT_BINARY"
  | "ARTIFACT_TOO_LARGE"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "PIN_LIMIT"
  | "RATE_LIMITED"
  | "SESSION_ARCHIVED";

/** `POST /artifacts` (CLI). */
export interface AddArtifactsRequest {
  spawnToken: string;
  paths: string[];
}

export interface AddArtifactResult {
  path: string;
  artifact?: ArtifactRow;
  outsideWorktree?: boolean;
  error?: { code: ArtifactErrorCode; message: string };
}

export interface AddArtifactsResponse {
  results: AddArtifactResult[];
}

export interface PinArtifactRequest {
  pinned: boolean;
}

export interface PinArtifactResponse {
  artifact: ArtifactRow;
}

/** JSON body of a failed `GET /artifacts/:id/content`. */
export interface ArtifactContentError {
  error: ArtifactErrorCode;
  message: string;
  size?: number;
  mime?: string;
  detail?: string;
}

// ── Review comments (mirrors rust/vst-types/src/comment_threads.rs + rest/comment_threads.rs) ──

export type ReviewSurface = "diff" | "file" | "markdown" | "html-source";
export type CommentPathKind = "repo" | "artifact";
/** Commit scope is not allowed (R41); distinct from the diff view's `DiffScope`. */
export type CommentDiffScope = "local" | "branch";
export type CommentSide = "old" | "new";
export type CommentAnchorState = "anchored" | "outdated" | "file_missing" | "cant_check";
export type CommentAnchorReason = "file_too_large" | "watch_limit";
export type TerminalDeliveryState =
  | "waiting"
  | "pasting"
  | "sent"
  | "timed_out"
  | "failed"
  | "cancelled";

/** Inclusive 1-based line span. */
export interface LineSpan {
  start: number;
  end: number;
}

/** One comment of an old `review` transcript row (read-only). */
export interface ReviewCommentSnapshot {
  id: string;
  pin: number;
  path: string;
  pathKind: CommentPathKind;
  surface: ReviewSurface;
  diffScope?: CommentDiffScope;
  side?: CommentSide;
  lines?: LineSpan;
  quote: string;
  text: string;
  anchor: CommentAnchorState;
  anchorReason?: CommentAnchorReason;
  baseSha?: string;
  oldStart?: number;
  oldEnd?: number;
  newStart?: number;
  newEnd?: number;
  lineStart?: number;
  lineEnd?: number;
  prefix?: string;
  suffix?: string;
  occurrence?: number;
  movedFrom?: string;
  createdAt?: string;
}

/** The comments of one turn (`NormalizedEvent.review`). */
export interface ReviewRecord {
  /** Branch name (or project name for direct sessions). */
  name: string;
  comments: ReviewCommentSnapshot[];
}

/** A Terminal comment send in flight or just finished. */
export interface TerminalDelivery {
  id: string;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  sessionId: string;
  state: TerminalDeliveryState;
  threadIds: string[];
  commentCount: number;
  bytes: number;
  message?: string;
  reason?: string;
  waitsBehind?: number;
  updatedAt: string;
}

/** `POST /worktrees/:id/terminal-deliveries` (and the `/projects/:id` twin). */
export interface CreateTerminalDeliveryRequest {
  /** Client UUID; becomes the immediate row's id. */
  terminalDeliveryId: string;
  sessionId: string;
  threadIds: string[];
  message?: string;
}

export interface CreateTerminalDeliveryResponse {
  delivery: TerminalDelivery;
}

/** `GET /sessions/:id/terminal-readiness` (a bounded pane probe, nothing is pasted). */
export type TerminalReadiness = "ready" | "awaiting_approval" | "unknown";
export interface TerminalReadinessResponse {
  readiness: TerminalReadiness;
}

// ── In-app browser (mirrors rust/vst-types/src/rest/browser.rs) ──────────────

export type BrowserTargetKind = "report" | "dev";

/** One live target in `BrowserRegistry` (`POST/GET /api/browser/targets`). */
export interface BrowserTargetInfo {
  targetId: string;
  kind: BrowserTargetKind;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  port: number;
  token: string;
  url: string;
  bootstrapUrl?: string;
  pathPrefix: string;
  /** 64-bit count serialized as JSON number. */
  blockedAssets: number;
  /** Resolved asset paths the listener actually blocked (never scraped from HTML). */
  blockedAssetPaths?: string[];
  allowProject: boolean;
  /** Changes when a file the report used changes. */
  contentStamp?: string;
  /** Requests for files outside the report's folder. */
  blockedOutside: number;
  /** Set by `open: true` when no window showing the scope took the open. */
  queued?: boolean;
  /** Set by `open: true` for a dev URL nothing is listening on. */
  warning?: string;
}

/** One agent `open`: the `browser:open` event and the items of `POST /api/browser/opens/take`. */
export interface BrowserOpen {
  openId: string;
  scopeKind: FileScope;
  scopeId: string;
  kind: BrowserTargetKind;
  /** The dev URL (`kind: "dev"`). */
  url?: string;
  /** The report file (`kind: "report"`): scope-relative, or absolute for an artifact. */
  path?: string;
  /** The dev target (`kind: "dev"`). */
  targetId?: string;
  /** The agent session that ran `vst browser open`. */
  openedBy?: string;
}

/** `POST /api/browser/opens/take` body. */
export interface TakeBrowserOpensRequest {
  scopeKind: FileScope;
  scopeId: string;
}

/** `POST /api/browser/opens/take` response: the scope's pending opens, removed by the call. */
export interface TakeBrowserOpensResponse {
  opens: BrowserOpen[];
}

/** `POST /api/browser/targets` body. */
export interface CreateBrowserTargetRequest {
  kind: BrowserTargetKind;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  path?: string;
  pathKind?: CommentPathKind;
  url?: string;
  clientHost?: string;
  /** When true, connected UIs open the target in the Browser tab (dev) or file preview (worktree report). */
  open?: boolean;
}

/** `GET /api/browser/local-addresses`: this machine's network addresses, usable in place of `localhost`. */
export interface BrowserLocalAddressesResponse {
  addresses: string[];
}

/** `GET /api/browser/ports`: what this sign-in may tunnel to. A missing route means an older daemon. */
export interface BrowserPorts {
  version: number;
  allowed: number[];
  maxTunnels: number;
}

/** `PUT` / `DELETE /api/browser/ports/:port` response. */
export interface BrowserAllowedPorts {
  allowed: number[];
}

/** One listening port of `GET /api/browser/ports/running`. */
export interface BrowserRunningPort {
  port: number;
  /** Page title; only for a port with a session. */
  title?: string;
  /** Short program name. */
  process?: string;
  sessionId?: string;
  worktreeId?: string;
}

/** `GET /api/browser/ports/running` response. */
export interface BrowserRunningPorts {
  ports: BrowserRunningPort[];
}

/** `GET /api/browser/targets` response. */
export interface BrowserTargetsResponse {
  targets: BrowserTargetInfo[];
}

/** `POST /api/browser/targets/:id/allow-project` response. */
export interface AllowProjectResponse {
  allowed: boolean;
}

/** `POST /api/browser/targets/:id/add-assets` body. */
export interface AddTargetAssetsRequest {
  paths: string[];
}

/** `POST /api/browser/targets/:id/add-assets` response. */
export interface AddTargetAssetsResponse {
  added: number;
  skippedDenied: number;
}

/** `POST /api/browser/screenshots` body. */
export interface SaveScreenshotRequest {
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  /** PNG bytes, base64 encoded (decoded cap: 5 MiB). */
  pngBase64: string;
}

/** `POST /api/browser/screenshots` response. */
export interface SaveScreenshotResponse {
  path: string;
}

/** A browser console entry returned by the `console` command. */
export interface BrowserConsoleLog {
  seq: number;
  level: string;
  text: string;
}

/** One agent command driven through the injected bridge. */
export type BrowserCommandKind =
  | { type: "reload" }
  | { type: "back" }
  | { type: "forward" }
  | { type: "url" }
  | { type: "snapshot"; selector?: string }
  | { type: "screenshot"; refId?: string; full?: boolean }
  | { type: "console"; level?: string; since?: number }
  | { type: "click"; refId: string }
  | { type: "fill"; refId: string; text: string }
  | { type: "press"; key: string }
  | { type: "scroll"; refId?: string; dy?: number }
  | { type: "wait"; text?: string; selector?: string; url?: string; timeoutMs?: number }
  | { type: "eval"; js: string };

/** `POST /api/browser/command` body (CLI -> daemon -> WS -> active pane). */
export interface BrowserCommandRequest {
  scopeKind?: ArtifactScopeKind;
  scopeId?: string;
  targetId?: string;
  command: BrowserCommandKind;
}

/** Result data carried by a command response. */
export interface BrowserCommandResult {
  url?: string;
  snapshot?: string;
  screenshotPath?: string;
  logs?: BrowserConsoleLog[];
  value?: string;
}

/** `POST /api/browser/command` response. */
export interface BrowserCommandResponse {
  requestId: string;
  ok: boolean;
  data?: BrowserCommandResult;
  error?: string;
}

/** `POST /api/browser/command-result` body (UI -> daemon). */
export interface BrowserCommandResultRequest {
  requestId: string;
  ok: boolean;
  data?: BrowserCommandResult;
  error?: string;
}

/** `POST /api/browser/command-result` response. */
export interface BrowserCommandResultAck {
  ok: boolean;
}

/** `ClientMessage::BrowserPaneFocus` — tells the daemon which Browser pane owns commands. */
export interface BrowserPaneFocusMessage {
  type: "browser:pane-focus";
  targetId: string;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  active: boolean;
  /** Only refresh the target's idle timer; the focused pane does not change. */
  keepalive?: boolean;
}

/** Machine-readable `error` codes of the comment routes. */
export type CommentErrorCode =
  | "not_found"
  | "invalid_path"
  | "cap_reached"
  | "text_too_long"
  | "quote_too_long"
  | "id_taken"
  | "comments_changed"
  | "scope_changed"
  | "not_attached"
  | "delivery_in_flight"
  | "delivery_pasting"
  | "TERMINAL_DELIVERY_UNSUPPORTED"
  | "internal"
  // comment threads
  | "invalid_target"
  | "unknown_picture"
  | "sending"
  | "empty_text"
  | "thread_full"
  | "agent_only"
  | "user_only"
  | "wrong_scope"
  | "not_sent"
  | "has_draft"
  | "cannot_attach"
  | "invalid_picture"
  | "picture_too_large"
  | "no_comments"
  | "unavailable"
  | "comments_too_large"
  | "comments_unsupported_for_vibe";

// ── Comment threads (mirrors rust/vst-types/src/comment_threads.rs + rest/comment_threads.rs) ──

export type TargetKind = "text" | "page" | "video" | "device";
/** `html` = picked on rendered HTML. */
export type TextSurface = "diff" | "file" | "markdown" | "html-source" | "html";

export interface TextDiff {
  scope: CommentDiffScope;
  side: CommentSide;
  baseSha?: string;
  old?: LineSpan;
  new?: LineSpan;
}

export interface TextTarget {
  kind: "text";
  surface: TextSurface;
  path: string;
  pathKind: CommentPathKind;
  lines?: LineSpan;
  diff?: TextDiff;
  quote: string;
  prefix: string;
  suffix: string;
  occurrence: number;
}

/** 0-1 of the upright picture; no `w`/`h` = a point. */
export interface TargetRegion {
  x: number;
  y: number;
  w?: number;
  h?: number;
}

export interface TargetElement {
  name: string;
  role?: string;
  selector?: string;
  id?: string;
  file?: string;
  line?: number;
  snippet?: string;
}

export interface RegionTarget {
  kind: "page" | "video" | "device";
  key: string;
  /** Set when `key` is a file, for any target kind. */
  pathKind?: CommentPathKind;
  /** Absent = all of it. */
  region?: TargetRegion;
  /** Picture pixels. */
  size?: { w: number; h: number };
  timeMs?: number;
  /** Text selected on a page. */
  quote?: string;
  element?: TargetElement;
  /** File-backed only; set by the daemon on create. */
  sourceTag?: string;
}

/** A target from a newer daemon: listed, never sent. */
export interface UnknownTarget {
  kind: "unknown";
}

export type CommentTarget = TextTarget | RegionTarget | UnknownTarget;

export interface Anchor {
  state: CommentAnchorState;
  reason?: string;
  lines?: LineSpan;
  movedFrom?: string;
}

export type CommentMessageState = "draft" | "sending" | "sent";

export interface CommentMessage {
  id: string;
  /** `"user"` or the agent's session id. */
  author: string;
  text: string;
  state: CommentMessageState;
  resolves?: boolean;
  attachedTo?: string;
  sendId?: string;
  sentTo?: string;
  turnId?: string;
  sentAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CommentThread {
  id: string;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  number: number;
  key: string;
  target: CommentTarget;
  anchor?: Anchor;
  pictureId?: string;
  resolvedAt?: string;
  /** `"user"` or a session id. */
  resolvedBy?: string;
  /** By `sentAt`, unsent last. */
  messages: CommentMessage[];
  createdAt: string;
  updatedAt: string;
}

/** What a turn keeps in the transcript (field `comments`). */
export interface SentComments {
  sendId: string;
  scopeName: string;
  items: SentComment[];
}

export interface SentComment {
  threadId: string;
  messageId: string;
  number: number;
  key: string;
  target: CommentTarget;
  text: string;
  anchor?: Anchor;
  pictureId?: string;
  /** Start of the thread's first message, on a reply. */
  replyTo?: string;
}

export type ThreadStatusFilter = "open" | "all";

export interface CommentThreadListResponse {
  threads: CommentThread[];
  nextNumber: number;
  resolvedCount: number;
  attachedTo: string | null;
  terminalDeliveries: TerminalDelivery[];
  /** This daemon has `attach-some`; an older one omits the field. */
  attachByThreadIds?: boolean;
}

export interface CreateCommentThreadRequest {
  /** Client-made; creation is idempotent by it. */
  id: string;
  target: CommentTarget;
  text: string;
  pictureId?: string;
  /** Session that opened the page or device (agent pick). */
  openedBy?: string;
  /** Default true. */
  attach?: boolean;
  /** Ask for this number back when it is free. */
  number?: number;
}

export interface CommentThreadResponse {
  thread: CommentThread;
}

export interface PutCommentDraftRequest {
  text: string;
}

export interface DeleteCommentDraftResponse {
  threadDeleted: boolean;
}

/** Agent only (`x-vst-session`). */
export interface CommentReplyRequest {
  text: string;
}

export interface ResolveCommentThreadRequest {
  note?: string;
}

export interface AttachCommentThreadsRequest {
  /** `null` detaches. */
  sessionId: string | null;
}

/** Body of `attach-some`; `null` detaches just the listed ones. */
export interface AttachSomeCommentThreadsRequest {
  sessionId: string | null;
  threadIds: string[];
}

export interface AttachCommentThreadsResponse {
  attachedTo: string | null;
  threadIds: string[];
}

export interface RenderCommentThreadsRequest {
  threadIds?: string[];
  message?: string;
}

export interface RenderCommentThreadsResponse {
  text: string;
  bytes: number;
  count: number;
}

export interface CommentPictureResponse {
  pictureId: string;
  width: number;
  height: number;
}

export interface AuthSession {
  tokenId: string;
  scope: string;
  connections: number;
  issuedAt: number;
  lastSeenAt: number;
  expiresAt?: number;
  deviceName?: string;
  /** What is connected (identity only; never used for auth). */
  client?: ClientInfo;
  /** User-set name for this paired device. */
  label?: string;
}

export type DiffScope = "local" | "branch" | "none" | "commit";

/** Which fork point a worktree's "branch" views compare against: its base branch, or the project's default
 *  branch (sent to the daemon as `base=default`; `"base"` sends nothing). */
export type CompareBase = "base" | "default";

/** Aggregate insertions/deletions against the worktree's base branch — see
 *  `GET /worktrees/:id/diffstat`. */
export interface DiffStat {
  insertions: number;
  deletions: number;
}

export type DiffStatState = "ok" | "unknown" | "unavailable" | "broken";

/** One worktree's cached diffstat (`worktree:diffstat` payload / `GET /worktrees/diffstats` value). */
export interface DiffStatEntry {
  insertions: number;
  deletions: number;
  state: DiffStatState;
  rev: number;
  hint?: string;
}

/** `GET /api/worktrees/diffstats` response. */
export interface DiffStatsSnapshot {
  stats: Record<string, DiffStatEntry>;
}

export type GitStatusChar = "M" | "A" | "D" | "R" | "?";

export interface ChangedPathEntry {
  path: string;
  status: GitStatusChar;
  /** Per-file line counts against the compared baseline. Undefined (both
   *  omitted together) for binary files, which have no meaningful line diff. */
  insertions?: number;
  deletions?: number;
  /** File mtime (ms since epoch). Only for `scope=local` entries that still
   *  exist on disk; absent for deleted files and other scopes. */
  mtimeMs?: number;
}

/** `GET /worktrees/:id/stat/*path` (in-root) and `GET .../artifacts/:artifactId/stat` (artifacts). */
export type FileStatKind = "file" | "dir" | "other";

export interface FileStat {
  /** Echo of the requested path (artifact route: the row's canonical absolute path). */
  path: string;
  /** Canonical absolute path; null when it could not be resolved. */
  absolutePath: string | null;
  kind: FileStatKind;
  /** Bytes; null for dir/other. */
  size: number | null;
  /** Unix ms mtime. */
  modifiedMs: number | null;
  /** In-root regular text file <= 2 MiB; null otherwise (always null for artifacts). */
  lineCount: number | null;
  inRoot: boolean;
}

/** `GET .../commits` body. `basePinMissing` is set for a submodule whose base pin is not in its repo (omitted when false). */
export interface CommitsResult {
  commits: CommitLogEntry[];
  basePinMissing?: boolean;
}

export interface CommitLogEntry {
  sha: string;
  shortSha: string;
  authorName: string;
  authorEmail: string;
  /** ISO 8601, author date. */
  date: string;
  subject: string;
  /** Full raw commit message (subject + body). Equal to `subject` when there's no body. */
  body: string;
  insertions: number;
  deletions: number;
  hasBinaryChanges: boolean;
  /**
   * True if this commit is unique to the worktree's branch (not already on
   * the base branch it forked from). False marks upstream/base-branch
   * history, which the VCS tool tab collapses by default.
   */
  isOnBranch: boolean;
}

/** How a submodule's checkout compares with the pin recorded at the worktree's
 *  base (merge-base with the base branch). Mirrors `SubmoduleBase` in
 *  `vst-types`. `ahead`/`behind` count commits in P..C / C..P. */
export interface SubmoduleBase {
  kind: "same" | "ahead" | "differs" | "new" | "missing";
  /** Commits in the checkout not in the base pin (kind `ahead` | `differs`). */
  ahead?: number;
  /** Commits in the base pin not in the checkout (kind `differs`). */
  behind?: number;
  /** The base's pinned commit, full sha (absent for `new`). */
  pin?: string;
}

/** One top-level `.gitmodules` submodule, joined with `git submodule
 *  status`'s pinned SHA/dirty-state — see `GET /worktrees/:id/submodules`.
 *  The fields after `status` are new; they are optional so a daemon that
 *  predates them still parses (the UI then shows only path/branch/sha). */
export interface SubmoduleInfo {
  path: string;
  sha: string | null;
  shortSha: string | null;
  /** The `.gitmodules` branch (not the checked-out one — see `headBranch`). */
  branch: string | null;
  subject: string | null;
  /** Legacy: compares with the PARENT's recorded pin, not the base. The UI no
   *  longer reads it; use `base` / `recorded` / `dirty`. */
  status: "clean" | "modified" | "out-of-date" | "uninitialized";
  /** Checked-out branch in the submodule; null/absent = detached or uninitialized. */
  headBranch?: string | null;
  /** Checkout sha equals the parent's index gitlink. True when uninitialized. */
  recorded?: boolean;
  /** The parent's index gitlink sha (for "Parent records X, checkout is Y"). */
  recordedSha?: string | null;
  /** Lines of `git status --porcelain` inside the submodule (0 when uninitialized). */
  dirty?: number;
  /** Range vs the base pin; null/absent = no range status (project scope,
   *  unresolvable base, uninitialized, or the probe failed). */
  base?: SubmoduleBase | null;
  /** The probe timed out/errored and no earlier value existed: show "—", never a guess. */
  probeFailed?: boolean;
}

export interface PrInfo {
  number: number;
  url: string;
  title: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  author: string | null;
  /** Forge that served this lookup. Absent when an older daemon answered. */
  provider?: ForgeProvider;
}

/** Mirrors daemon `PrLookupResult` (Rust `vst_types::rest::worktrees::PrLookupResult`) — the
 *  body shape of `GET /worktrees/:id/pr`. A tagged union so "couldn't check"
 *  is never confused with "definitely no PR" (the bug this replaced). */
export type PrLookupResult =
  | { kind: "pr"; pr: PrInfo }
  | { kind: "no_pr" }
  | { kind: "not_github" }
  | { kind: "no_credentials" }
  | {
      kind: "error";
      reason: "network" | "rate_limited" | "auth" | "api";
      message: string;
      retryAfterMs?: number;
    };

export interface ProjectBranchesResponse {
  branches: string[];
  /** Null for a non-git project (the daemon sends null in that case). */
  defaultBranch: string | null;
}

export interface ProjectMapWorktree {
  id: string;
  branch?: string;
  headSha?: string;
  ahead?: number;
  behind?: number;
  forkSha?: string;
  baseWorktreeId?: string;
  error?: string;
}

export interface ProjectMapGit {
  projectId: string;
  isGit: boolean;
  mainBranch?: string;
  mainSha?: string;
  worktrees: ProjectMapWorktree[];
}

export interface CreateWorktreeBody {
  projectId: string;
  /**
   * Optional (branch-name-optional). Omitted → the daemon derives a name
   * from `prompt`, or auto-generates a `wip/<worktree-id>` placeholder when
   * there's no prompt either.
   */
  branch?: string;
  modeId?: string;
  cli?: CliId;
  model?: string;
  dir?: string;
  baseBranch?: string;
  prompt?: string;
  useTmux?: boolean;
  /** `"json"` selects the JSON agent-chat channel for the main agent. */
  channel?: Channel;
  /**
   * JSON-channel callers that stage attachments before sending turn 1 (see
   * `sendJsonFirstTurn`) should still pass `prompt` here so the daemon can
   * derive the auto name / `initialPrompt` from it, but set this to `true`
   * so the daemon does NOT also auto-enqueue that prompt as turn 1 — the
   * caller sends it itself once attachments are uploaded. No-op outside the
   * JSON channel.
   */
  skipAutoTurn?: boolean;
  /** See `CreateSessionBody.accountId` — the main session runs under this
   *  account (id, label, or `"system"`; the server resolves it). Absent = the
   *  server's default rule. */
  accountId?: string;
  /** Optional permission choice for the new agent (absent ≡ inherit). */
  permissionChoice?: PermissionChoice;
  /** Optional space to auto-join when created. */
  spaceId?: string;
}

export interface CreateSessionBody {
  worktreeId: string;
  modeId: string | null;
  cli?: CliId;
  model?: string;
  dir?: string;
  type: SessionType;
  prompt?: string;
  useTmux?: boolean;
  /** `"json"` selects the JSON agent-chat channel. */
  channel?: Channel;
  /** Optional display name for terminals; blank → daemon assigns "Terminal N". */
  name?: string;
  /** See `CreateWorktreeBody.skipAutoTurn`. */
  skipAutoTurn?: boolean;
  /**
   * Terminals only: return the scope's existing live terminal instead of
   * creating another (the dock's auto-create sets this so two clients can't
   * both create one). Absent ≡ false.
   */
  onlyIfNone?: boolean;
  /** Account to run the session under (id, label, or `"system"`; the server
   *  resolves it). Absent = the server's default rule. */
  accountId?: string;
  /** Optional permission choice for the new agent (absent ≡ inherit). */
  permissionChoice?: PermissionChoice;
  /** Optional space to auto-join when created. */
  spaceId?: string;
  /** Spawn as a subagent of this session: sets `parentSessionId`, inherits its
   *  `dir`/setup and joins its spaces. */
  sourceAgentId?: string;
}

/** `POST /sessions` with `target: "vibe"` (a new Vibe chat). `api.createVibeChat`
 *  adds `target` and `type`. Setup defaults to the Vibe's harness/model/mode. */
export interface CreateVibeChatBody {
  vibeId: string;
  modeId?: string;
  cli?: CliId;
  model?: string;
  prompt?: string;
  channel?: Channel;
  useTmux?: boolean;
  skipAutoTurn?: boolean;
  accountId?: string;
  permissionChoice?: PermissionChoice;
  spaceId?: string;
  sourceAgentId?: string;
}

/** Body for creating a direct session (no worktree). */
export interface CreateDirectSessionBody {
  target: "direct";
  projectId: string;
  type: SessionType;
  modeId?: string;
  cli?: CliId;
  model?: string;
  dir?: string;
  prompt?: string;
  useTmux?: boolean;
  /** `"json"` selects the JSON agent-chat channel. */
  channel?: Channel;
  name?: string;
  /** See `CreateWorktreeBody.skipAutoTurn`. */
  skipAutoTurn?: boolean;
  /** See `CreateSessionBody.onlyIfNone`. */
  onlyIfNone?: boolean;
  /** See `CreateSessionBody.accountId` — the same `POST /sessions` body. */
  accountId?: string;
  /** Optional permission choice for the new agent (absent ≡ inherit). */
  permissionChoice?: PermissionChoice;
  /** Optional space to auto-join when created. */
  spaceId?: string;
  /** See `CreateSessionBody.sourceAgentId`. */
  sourceAgentId?: string;
}

/** Body for adding a new project. */
export interface AddProjectBody {
  path: string;
  name?: string;
  /** When true, run the git-ready setup script (init + .gitignore + initial
   *  `main` commit) against the directory after registering it. */
  setup?: boolean;
}

/** Response from POST /projects. Extends Project with an optional `warning`
 *  when `setup: true` was requested but the setup script failed (the project
 *  stays registered regardless — see daemon routes/projects.ts). */
export type AddProjectResponse = Project & { warning?: string };

export interface CreateModeBody {
  name: string;
  cli: CliId;
  context: string;
  presetId?: string;
  model?: string;
  /** Optional explicit icon key; when absent the daemon derives it from cli/model. */
  icon?: string;
}

export interface UpdateModeBody {
  name?: string;
  cli?: CliId;
  context?: string;
  model?: string;
  /** Optional explicit icon key; when absent the daemon re-derives it on cli/model change. */
  icon?: string;
}

export interface TerminalApi {
  openSession: (sessionId: string, cols: number, rows: number) => Promise<boolean>;
  closeSession: (sessionId: string) => Promise<void>;
  sendKeystroke: (sessionId: string, data: string) => Promise<void>;
  resizeSession: (sessionId: string, cols: number, rows: number) => Promise<void>;
  /** Diagnostic channel (mobile double-text investigation): ship batched input/
   *  composition events to the daemon's input-debug log. Optional so the mock
   *  can omit it. */
  sendDebug?: (entries: Record<string, unknown>[]) => Promise<void>;
}

/**
 * Markdown per-element styling overrides (mirror of the Rust `MarkdownStyle`),
 * stored server-side in `~/.vibe-station/config.json`. Only overrides are
 * stored — an absent/empty value means "use the active theme's defaults".
 * Every field maps to a `--md-*` CSS custom property (see the Phase 2 theme
 * blocks and Phase 5's consumer).
 */
export interface MarkdownStyle {
  h1?: { size?: string; color?: string; weight?: number };
  h2?: { size?: string; color?: string; weight?: number };
  h3?: { size?: string; color?: string; weight?: number };
  h4?: { size?: string; color?: string; weight?: number };
  h5?: { size?: string; color?: string; weight?: number };
  h6?: { size?: string; color?: string; weight?: number };
  bold?: { weight?: number; color?: string };
  italic?: { style?: string; color?: string };
  inlineCode?: { bg?: string; color?: string };
  codeBlock?: { bg?: string; color?: string; border?: string };
  codeFontFamily?: string;
  blockquote?: { border?: string; color?: string };
  link?: { color?: string };
}

export type FileScrollMap = "marks" | "minimap";

/** User-configurable settings from GET/PATCH /settings */
export interface Settings {
  defaultProjectsDir: string;
  /** Runtime-computed home dir (not persisted) — for `~` display/expansion. */
  homeDir?: string;
  /** Directories scanned for `<dir>/*\/SKILL.md` user skills (Decision 11). */
  skillPaths?: string[];
  /** Selected 14-way theme id (see `web-ui/src/theme/registry.ts`). Opaque
   *  string, not validated against the registry server-side. Absent → default
   *  `"vibestation-dark"`. */
  themeId?: string;
  /** Markdown per-element styling overrides (see `MarkdownStyle`). Absent →
   *  the active theme's defaults. */
  markdownStyle?: MarkdownStyle;
  /** Sticky content-search toggle state (Search tab) — persisted across sessions. */
  searchCaseSensitive?: boolean;
  searchRegex?: boolean;
  searchWholeWord?: boolean;
  /** Mode last used to start a draft agent; preselected on the next draft. */
  lastModeId?: string;
  /** Absent -> `minimap` (see `effectiveScrollMapMode` for when marks are shown anyway). */
  fileScrollMap?: FileScrollMap;
  /** When true, file/code-change Rich Chat tool entry rows default collapsed. */
  compactToolBlocks?: boolean;
  /** When true, pressing Enter in Rich Chat sends immediately: steer when
   *  eligible, otherwise interrupt the active turn and run the new prompt. */
  enterIsSendNow?: boolean;
  /** Global default permission settings. */
  permissions?: SettingsPermissions;
}

/** A directory-scanned skill catalog entry from GET /skills (Settings panel only). */
export interface Skill {
  name: string;
  description: string;
  argumentHint?: string;
  path: string;
}

/** Per-directory scan outcome from GET /skills. */
export interface SkillDirectory {
  path: string;
  skillCount: number;
  /** A real failure (permissions, I/O) — rendered as an error. */
  error?: string;
  /** Directory is absent. Normal for a shipped default whose CLI is not
   *  installed; rendered muted, never as an error. */
  missing?: boolean;
}

/** Response from GET /skills. */
export interface SkillsResponse {
  skills: Skill[];
  directories: SkillDirectory[];
}

/** Body for POST /projects/create — create a brand new project directory. */
export interface CreateProjectBody {
  /** Project name (directory name). */
  name: string;
  /** Parent directory override (default: settings.defaultProjectsDir). */
  dir?: string;
  /** Optional: start an agent after creating. */
  startAgent?: {
    modeId: string;
    prompt?: string;
    useWorktree?: boolean;
    /** Branch name for the worktree (useWorktree only). Default "feature". */
    branch?: string;
    permissionChoice?: PermissionChoice;
  };
}

/** Response from POST /projects/create. */
export interface CreateProjectResponse {
  project: Project;
  worktree?: Worktree;
  session?: Session;
  warning?: string;
}

/** Response from GET /fs/complete — directory-only autocomplete. */
export interface FsCompleteResponse {
  /** The directory being listed (absolute path). */
  base: string;
  /** Child directories matching the completion, sorted by name (capped). */
  entries: { name: string; path: string }[];
  /** True when the directory has more matching entries than were returned
   *  (i.e. `entries` was capped) — surfaced so a full-listing UI (the Browse
   *  dialog) can tell the user results are incomplete instead of silently
   *  omitting entries past the cap. */
  truncated: boolean;
}

/** Response from GET /fs/check — path inspection metadata. */
export interface FsCheckResponse {
  exists: boolean;
  isDirectory: boolean;
  isGit: boolean;
  /** Whether the repo's HEAD resolves to a commit. Only meaningful when
   *  `isGit` is true — null otherwise (not a repo, or path doesn't exist). */
  hasCommits: boolean | null;
}

export interface DeviceDiskInfo {
  usedBytes: number;
  totalBytes: number;
  availableBytes: number;
  mountPoint: string;
}

/** `PUT /projects/:id/worktree-order` success. */
export interface WorktreeOrderResult {
  ok: true;
}

export type FolderBaseKind = "project" | "worktree";

export interface Folder {
  baseKind: FolderBaseKind;
  baseId: string;
  dir: string;
  hiddenAt: string | null;
  pinnedAt: string | null;
  sortOrder: number | null;
  sessionCount: number;
  submodule: boolean;
  /** The folder is gone from disk. Computed by the daemon on each read, never stored. */
  missing: boolean;
}

export interface PatchFolderFlagBody {
  baseKind: FolderBaseKind;
  baseId: string;
  dir: string;
  value: boolean;
}

export interface BaseOrderBody {
  keys: string[];
}

export interface BaseOrderResult {
  ok: boolean;
}

export type BaseKind = "space" | "project" | "worktree" | "vibe";

export interface PutLayoutBody {
  rev: number;
  clientId: string;
  json: unknown;
}

export interface LayoutResponse {
  rev: number;
  json: unknown;
}

export interface WorktreeDiskUsage {
  id: string;
  diskBytes: number;
}

export interface DiskUsageResponse {
  device: DeviceDiskInfo;
  worktrees: WorktreeDiskUsage[];
}

/** Mirrors daemon `LspLanguageSurveyEntry` (rust/vst-types/src/rest/lsp.rs). */
export interface LspLanguageSurveyEntry {
  language: string;
  displayName: string;
  command: string;
  installedOnHost: boolean;
  installCommand: string | null;
  installNote: string | null;
}

/** Response from GET /lsp/languages. */
export interface LspLanguageSurveyResponse {
  languages: LspLanguageSurveyEntry[];
}

/** One CC0 wallpaper (`GET /api/wallpapers`).
 *  Mirrors `WallpaperEntry` in `rust/vst-types/src/rest/wallpapers.rs` — that
 *  module is the source of truth (hand-mirrored, no codegen). `id` is the
 *  mobile id (`wp-001`..`wp-031`) and is the stable identity every per-client
 *  wallpaper preference stores. */
export interface WallpaperEntry {
  id: string;
  name: string;
  /** `"places"` | `"abstract"` (free-form upstream category). */
  category: string;
  /** `"dark"` | `"light"` | `"any"`. */
  mode: "dark" | "light" | "any";
  /** Upstream full-size image (https). Never used as a URL in the UI — see
   *  `fetchWallpaperBlob` (Tauri auth is a Bearer header). */
  url: string;
  /** Upstream thumbnail; equals `url` when the source has no separate thumb. */
  thumbnailUrl: string;
  /** sha256 of the upstream full image, when the source publishes one. */
  fullSizeSha?: string | null;
  thumbnailSha?: string | null;
  width: number;
  height: number;
  license?: string | null;
  /** Absent when the source lists the author as "unknown". */
  author?: string | null;
  sourcePage?: string | null;
}

/** Response from GET /api/wallpapers. */
export interface WallpaperCatalogResponse {
  version: number;
  wallpapers: WallpaperEntry[];
}

/** Machine-readable wallpaper image error codes (the image route's JSON `error`).
 *  Mirrors `WallpaperErrorCode` in `rust/vst-types/src/rest/wallpapers.rs`. */
export type WallpaperErrorCode =
  | "WALLPAPER_NOT_FOUND"
  | "WALLPAPER_UNAVAILABLE"
  | "WALLPAPER_BACKING_OFF"
  | "VALIDATION_ERROR";

/** `POST /api/sessions/:id/self-name` request body.
 *  Mirrors `SelfNameBody` in `rust/vst-types/src/rest/self_name.rs`. */
export interface SelfNameBody {
  name: string;
}

/** `POST /api/sessions/:id/self-name` success response (renames the session only).
 *  Mirrors `SelfNameResult` in `rust/vst-types/src/rest/self_name.rs`. */
export interface SelfNameResult {
  ok: boolean;
  /** false ⇒ nothing changed; `reason` says why. */
  applied: boolean;
  /** The session name after the call. */
  name: string | null;
  /** Present iff `applied === false`. */
  reason?: "already_named" | "user_named";
}

/** `POST /api/worktrees/:id/self-name` request body; `sessionId` is the caller.
 *  Mirrors `WorktreeSelfNameBody` in `rust/vst-types/src/rest/self_name.rs`. */
export interface WorktreeSelfNameBody {
  name: string;
  sessionId: string;
}

/** `POST /api/worktrees/:id/self-name` success response.
 *  Mirrors `WorktreeSelfNameResult` in `rust/vst-types/src/rest/self_name.rs`. */
export interface WorktreeSelfNameResult {
  ok: boolean;
  /** false ⇒ nothing changed; `reason` says why. */
  applied: boolean;
  /** The worktree name after the call. */
  name: string | null;
  /** Present iff `applied === false`. */
  reason?: "already_named" | "user_named" | "not_main";
}

/** `POST /worktrees|projects/:id/resolve-refs` response (mirrors `vst-types` `ResolveRefsResult`). */
export interface ResolveRefsResult {
  /** Input sha -> full 40-char sha, for the shas that are commits in this repo (absent = not a commit). */
  commits: Record<string, string>;
  /** The repo's forge when `origin` is a known GitHub/GitLab remote; `webUrl` is always `https://…`. */
  forge: { provider: ForgeProvider; webUrl: string } | null;
}

export type ResolveLinkResult =
  | { status: "ok"; rel: string; kind: "file" | "dir"; size: number; binary: boolean }
  /** Outside the root but a live artifact of the chat's scope; `path` is the canonical absolute path (the tab key). */
  | { status: "artifact"; path: string; size: number }
  | { status: "not_found" }
  | { status: "outside" };

// Mirrors rust/vst-types/src/permissions.rs — keep in sync
export type ToolKind = AcpToolKind;

export type PermissionLevel = "ask" | "auto_approve";

export type PermissionChoice = PermissionLevel | "inherit";

export type PermissionSource = "agent" | "worktree" | "global";

export interface EffectivePermission {
  level: PermissionLevel;
  source: PermissionSource;
}

export type PermissionAnswerChoice = "allow_once" | "allow_kind" | "deny";

export type PermissionPreview =
  | { type: "command"; command: string }
  | { type: "diff"; path: string; diff?: string }
  | { type: "url"; url: string }
  | { type: "path"; path: string };

export interface PendingPermission {
  id: string;
  toolCallId: string;
  kind: ToolKind | null;
  title: string;
  preview: PermissionPreview | null;
  note: string | null;
  choices: PermissionAnswerChoice[];
  createdAt: string;
}

export interface SessionPermissions {
  sessionId: string;
  rev: number;
  permissionChoice: PermissionChoice;
  effective: EffectivePermission;
  cannotAskReason: string | null;
  /** What Ask does not cover for this agent's harness/channel (Ask supported but partial). */
  askCaveat?: string | null;
  allowedKinds: ToolKind[];
  pending: PendingPermission[];
  needsRestart?: boolean;
  /** Name of the connected MCP app that started this agent, if one did. */
  startedBy?: string;
  /** Whether that app's redirect host was recognised; set with `startedBy`. */
  startedByHost?: McpHostKind;
}

export interface PermissionChangeResult {
  permissionChoice: PermissionChoice;
  cannotAsk: number;
  waiting: number;
}

export interface PermissionOutcomeLine {
  choice: PermissionAnswerChoice;
  kind?: ToolKind;
  title: string;
  /** The tool call the answered approval card was for. */
  toolCallId?: string;
}

export interface SettingsPermissions {
  default: PermissionLevel;
}


// ── Devices (mirrors rust/vst-types/src/devices.rs) ──────────────────────────

export type DeviceKind = "emulator" | "simulator" | "phone";
export type DevicePlatform = "android" | "ios";
export type DeviceStatus =
  | "stopped"
  | "booting"
  | "live"
  | "unauthorized"
  | "disconnected"
  | "not_answering"
  | "failed";
/** What an agent is doing now. A closed set: never typed text or labels. */
export type AgentAction = "looking" | "tapping" | "swiping" | "typing" | "pressing" | "installing" | "resuming";
/** 0-1 of the upright picture. */
export interface DevicePoint {
  x: number;
  y: number;
}
export type DeviceHolder =
  | { by: "agent"; sessionId: string; action?: AgentAction; pointer?: DevicePoint }
  | { by: "user"; pausedSessionId?: string };
export interface Device {
  /** `avd:<name>`, `phone:<hardware serial>` or `sim:<udid>`. */
  id: string;
  name: string;
  kind: DeviceKind;
  platform: DevicePlatform;
  status: DeviceStatus;
  osVersion?: string;
  /** Upright size in dp (Android) or points (iOS). */
  width?: number;
  height?: number;
  rotation?: number;
  holder?: DeviceHolder;
  app?: string;
  screen?: string;
  locked?: boolean;
  appClosed?: boolean;
  installing?: boolean;
  viewOnly?: boolean;
  agentsAllowed?: boolean;
  startedByAgent?: string;
  failure?: string;
}
export interface ToolingNotice {
  platform: DevicePlatform;
  kind: "missing_adb" | "missing_xcode" | "missing_idb";
  detail: string;
}
export interface DeviceList {
  machine: string;
  devices: Device[];
  notices: ToolingNotice[];
  /** The recordings under way. */
  recording?: DeviceRecording[];
}
export interface DeviceRecording extends DeviceCaptureRequest {
  /** The device. */
  id: string;
  /** When it began, milliseconds since the Unix epoch. */
  since: number;
}
export type DeviceButton = "back" | "home" | "recents" | "power" | "volume_up" | "volume_down";
export type DeviceAppearance = "light" | "dark";
export type DeviceAction =
  | { type: "tap"; x: number; y: number }
  | { type: "tapElement"; element: string }
  | { type: "swipe"; x1: number; y1: number; x2: number; y2: number; ms: number }
  | { type: "scroll"; x: number; y: number; dx: number; dy: number }
  | { type: "type"; text: string }
  | { type: "key"; code: string; shift?: boolean; ctrl?: boolean; meta?: boolean; alt?: boolean }
  | { type: "press"; button: DeviceButton }
  | { type: "rotate" }
  | { type: "appearance"; mode: DeviceAppearance }
  | { type: "openLink"; url: string };
export interface DeviceInputRequest {
  action: DeviceAction;
  /** Repeated by "Do it on all": refused with `held` instead of taking over. */
  mirrored?: boolean;
}
export interface UiElement {
  id?: string;
  name: string;
  role: string;
  rect: { x: number; y: number; w: number; h: number };
  /** How many listed elements contain it: the nearest earlier element with a smaller depth is its parent. */
  depth: number;
  /** It takes presses itself. */
  clickable?: boolean;
  file?: string;
  line?: number;
}
export interface DeviceUiResponse {
  elements: UiElement[];
  source: string;
  /** The elements' source lines may not match the code as it is now. */
  sourceOutdated?: boolean;
}
export interface DeviceStopRequest {
  force?: boolean;
}
export interface DeviceSettings {
  adbPath?: string;
}
export interface DeviceAgentsAllowedRequest {
  allowed: boolean;
}
export interface DeviceInstallRequest {
  path: string;
  /** Don't record source file:line for this app. */
  noSourceLines?: boolean;
}
export interface DeviceInstallResponse {
  commit?: string;
  worktree?: string;
}
export interface DeviceCaptureRequest {
  scopeKind: "worktree" | "project";
  scopeId: string;
}
export interface DeviceCaptureResponse {
  path: string;
}
/** Daemon → viewer text frames on `/ws/device`. Video is binary:
 *  `[u8 flags, bit0 = key][u32 BE seq][AVCC access unit]`. */
export type DeviceStreamEvent =
  | { type: "config"; codec: string; description: string; width: number; height: number }
  | { type: "state"; device: Device }
  | { type: "error"; code: string };
export type TouchPhase = "down" | "move" | "up" | "cancel";
/** Viewer → daemon text frames on `/ws/device`. */
export type DeviceViewerMessage =
  | { type: "ack"; seq: number; backlog: number }
  | { type: "size"; long: number }
  | { type: "visible"; visible: boolean }
  | { type: "input"; action: DeviceAction }
  | { type: "touch"; phase: TouchPhase; x: number; y: number };

// ── MCP server (mirrors rust/vst-types/src/rest/mcp.rs; all times are unix seconds) ──

export type McpAccess = "read" | "control_ask" | "full";
export type McpAddressKind = "tailscale" | "cloudflare_named" | "cloudflare_quick" | "custom" | "local";
export type McpState = "off" | "starting" | "on" | "setup" | "down" | "error";
export type McpProblemCode =
  | "helper_missing"
  | "needs_sign_in"
  | "signing_in"
  | "signed_out"
  | "funnel_not_allowed"
  | "needs_machine_auth"
  | "https_not_enabled"
  | "cloudflared_missing"
  | "cloudflared_outdated"
  | "token_rejected"
  | "port_in_use"
  | "unreachable"
  | "disconnected"
  | "tunnel_stopped"
  | "internal";

export interface McpProblem {
  code: McpProblemCode;
  message: string;
  since: number;
  adminUrl?: string;
}

export type McpHostKind = "known" | "local" | "unknown";

/** An agent an app is waiting on: it needs an approval in vibe-station. */
export interface McpWaitingAgent {
  sessionId: string;
}

export interface McpApp {
  clientId: string;
  name: string;
  redirectHost: string;
  hostKind: McpHostKind;
  access: McpAccess;
  createdAt: number;
  /** Equals `createdAt` until the app first uses its access. */
  lastUsedAt: number;
  expiresAt: number;
  /** The public address changed since this app last connected. */
  hasOldAddress: boolean;
  waitingAgents: McpWaitingAgent[];
}

export interface McpStatus {
  state: McpState;
  problem?: McpProblem;
  kind: McpAddressKind;
  /** Ends in `/mcp`. */
  publicUrl?: string;
  /** `http://127.0.0.1:<port>`, no path. */
  localUrl: string;
  port: number;
  nextFreePort?: number;
  hostname?: string;
  customUrl?: string;
  tokenSaved: boolean;
  deviceName: string;
  addressChanged: boolean;
  lastReachedAt?: number;
  apps: McpApp[];
  cloudflared?: CloudflaredBinary;
  installHint?: DoctorHintDto;
  /** Set with `installHint`. */
  hostOs?: string;
}

/** `GET /mcp`. */
export interface McpStatusResponse {
  status: McpStatus;
  canManage: boolean;
}

/** `POST /mcp/enable`. */
export interface McpEnableBody {
  kind: McpAddressKind;
  hostname?: string;
  tunnelToken?: string;
  customUrl?: string;
  port?: number;
}

/** `POST /mcp/retry`. */
export interface McpRetryBody {
  tunnelToken?: string;
  port?: number;
}

/** `POST /mcp/sign-in`. */
export interface McpSignInResult {
  loginUrl: string;
}

/** Answer of `POST /mcp/connect-code`: the only place the code appears. */
export interface McpConnectCode {
  /** `XXXX-XXXX`, to paste into the app's sign-in page. */
  code: string;
  /** Unix seconds. */
  expiresAt: number;
}

/** `POST /mcp/connect-code` and `PATCH /mcp/apps/:clientId`. */
export interface McpAccessBody {
  access: McpAccess;
}
