import type {
  AddProjectBody,
  AddProjectResponse,
  AddTargetAssetsRequest,
  AddTargetAssetsResponse,
  AllowProjectResponse,
  Attachment,
  AuthSession,
  BeginEditResponse,
  BrowserCommandRequest,
  BrowserCommandResponse,
  BrowserCommandResultAck,
  BrowserCommandResultRequest,
  BrowserLocalAddressesResponse,
  BrowserPaneFocusMessage,
  BrowserTargetInfo,
  BrowserTargetsResponse,
  TakeBrowserOpensRequest,
  TakeBrowserOpensResponse,
  ChangedPathEntry,
  Channel,
  CarryOver,
  CliId,
  CreateBrowserTargetRequest,
  SaveScreenshotRequest,
  SaveScreenshotResponse,
  CommitLogEntry,
  FileStat,
  LocalQrResponse,
  Machine,
  PatchProjectBody,
  PostProjectIconBody,
  PatchMachineBody,
  LspLanguageSurveyResponse,
  MarkdownStyle,
  Mention,
  MobileQrResponse,
  NormalizedEvent,
  SentComments,
  NormalizedEventProvider,
  PrInfo,
  CreateDirectSessionBody,
  OobeState,
  CreateDraftSessionBody,
  CreateModeBody,
  CreateProjectBody,
  CreateProjectResponse,
  CreateSessionBody,
  CreateWorktreeBody,
  DetectAndBundleResult,
  DoctorReport,
  DiffStat,
  DiffStatEntry,
  DiffStatsSnapshot,
  DiskUsageResponse,
  DraftConfig,
  EnableTailscaleResponse,
  FileScope,
  FileScrollMap,
  FsCheckResponse,
  FsCompleteResponse,
  GutterResult,
  HealthResponse,
  LimitSlotRef,
  LimitsRefreshResult,
  LimitsSnapshot,
  Mode,
  NetworkAccess,
  PatchSessionModeBody,
  PatchSessionModeResult,
  PermissionAnswerChoice,
  PermissionChangeResult,
  PermissionChoice,
  PermissionLevel,
  Project,
  ProjectBranchesResponse,
  ResolveLinkResult,
  ResolveRefsResult,
  SearchResult,
  FileSearchResult,
  ResetBody,
  ResetResult,
  SendChatResponse,
  Session,
  ScheduleSnapshot,
  SessionMeta,
  SessionPermissions,
  SettingsPermissions,
  ToolKind,
  Settings,
  SkillsResponse,
  StarterBundleResult,
  SubmoduleInfo,
  SupportedCli,
  TranscriptResponse,
  TaskOutput,
  TranscriptAroundPage,
  TranscriptOutlineSummary,
  TranscriptOutlineWindow,
  TranscriptPage,
  TranscriptSincePage,
  TranscriptSearchPage,
  TranscriptSearchScope,
  TreeEntry,
  TailscaleQrResponse,
  TailscaleStatus,
  TailscaleUpResponse,
  TunnelState,
  UpdateModeBody,
  UploadAttachmentsResponse,
  WSEvent,
  StartDraftResult,
  Worktree,
  WorktreeOrderResult,
  AddSpaceMemberResponse,
  CreateSpaceBody,
  CreateVibeBody,
  BaseKind,
  BaseOrderBody,
  BaseOrderResult,
  Folder,
  LayoutResponse,
  NewSpaceMember,
  PatchFolderFlagBody,
  PatchSessionParentBody,
  PatchSessionParentResult,
  PatchSpaceBody,
  PatchVibeBody,
  PinSpaceBody,
  PutLayoutBody,
  ReorderSpaceMembersBody,
  SessionUndoneResponse,
  SessionViewedResponse,
  Space,
  Vibe,
  VibeAboutResponse,
  VibeDeletePreview,
  VibeExternalActionBody,
  VibeTopicResponse,
  VibeTopicSummary,
} from "./types";
import { createFoldersMock } from "./mockFolders";
import { createSpacesMock } from "./mockSpaces";
import { createVibesMock } from "./mockVibes";
import { seedRevampDemo } from "./mockRevampDemo";
import { ApiError } from "./errors";
import { createMockArtifacts } from "./mockArtifacts";
import { createMockCommentThreads } from "./mockComments";
import { createMockDraftText } from "./mockDraftText";
import { createMockMediaClient } from "./mockMedia";
import { createMockDevices } from "./mockDevices";
import { createMockDashboardLayout } from "./mockDashboardLayout";
import { createMockMcp, mockMcpScenarioFromUrl } from "./mockMcp";
import {
  accountCapabilitiesFor,
  createMockAccounts,
  mockAccountLimitResults,
  mockAccountNames,
  mockAccountSwitchPlan,
} from "./mockAccounts";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { PRESET_BUG_FIX_TEXT, PRESET_PLANNING_TEXT } from "@/lib/modeContextPresets";
import { mockSearchTranscript, mockGetTranscriptAround, mockGetTranscriptSince } from "./mockTranscriptSearch";
import { mockTranscriptOutline, mockTranscriptOutlineWindow } from "./mockTranscriptOutline";
import type { ConnectionState } from "./client";

function nowIso() {
  return new Date().toISOString();
}

/** Module-local harness-limits snapshot (host "demo-host", claude five_hour
 *  42% + seven_day 61%, codex primary 4% cadence 43200, agy gemini_5h 12% +
 *  gemini_weekly 83% + 3p_5h 47% + 3p_weekly 5% + gemini_argon_wtu_weekly
 *  100%). Kept per-module so `setLimitSlots` mutates the same object the mock
 *  returns and emits. */
const mockLimits: LimitsSnapshot = {
  host: "demo-host",
  slots: [
    { harness: "claude", windowId: "five_hour" },
    { harness: "claude", windowId: "seven_day" },
  ],
  harnesses: [
    {
      harness: "claude",
      status: "ok",
      message: null,
      asOf: new Date().toISOString(),
      windows: [
        {
          harness: "claude",
          windowId: "five_hour",
          cadenceMinutes: 300,
          usedPct: 42,
          resetsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          asOf: new Date().toISOString(),
          status: "ok",
        },
        {
          harness: "claude",
          windowId: "seven_day",
          cadenceMinutes: 10080,
          usedPct: 61,
          resetsAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
          asOf: new Date().toISOString(),
          status: "ok",
        },
      ],
    },
    {
      harness: "codex",
      status: "ok",
      message: null,
      asOf: new Date().toISOString(),
      windows: [
        {
          harness: "codex",
          windowId: "primary",
          cadenceMinutes: 43200,
          usedPct: 4,
          resetsAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
          asOf: new Date().toISOString(),
          status: "ok",
        },
      ],
    },
    {
      harness: "agy",
      status: "ok",
      message: null,
      asOf: new Date().toISOString(),
      windows: [
        {
          harness: "agy",
          windowId: "gemini_5h",
          cadenceMinutes: 300,
          usedPct: 12,
          resetsAt: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
          asOf: new Date().toISOString(),
          status: "ok",
        },
        {
          harness: "agy",
          windowId: "gemini_weekly",
          cadenceMinutes: 10080,
          usedPct: 83,
          resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
          asOf: new Date().toISOString(),
          status: "ok",
        },
        {
          harness: "agy",
          windowId: "3p_5h",
          cadenceMinutes: 300,
          usedPct: 47,
          resetsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          asOf: new Date().toISOString(),
          status: "ok",
        },
        {
          harness: "agy",
          windowId: "3p_weekly",
          cadenceMinutes: 10080,
          usedPct: 5,
          resetsAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString(),
          asOf: new Date().toISOString(),
          status: "ok",
        },
        {
          harness: "agy",
          windowId: "gemini_argon_wtu_weekly",
          cadenceMinutes: 10080,
          usedPct: 100,
          resetsAt: new Date(Date.now() + 1 * 24 * 60 * 60 * 1000).toISOString(),
          asOf: new Date().toISOString(),
          status: "ok",
        },
      ],
    },
    // Per-account results (System results stay FIRST within each harness, so
    // `results.find(h => h.harness === "claude")` still returns System).
    ...mockAccountLimitResults(),
  ],
};

/** Fixed home dir + directory tree for the mock `/fs/complete` autocomplete. */
const MOCK_HOME = "/home/user";
const MOCK_FS_TREE: Record<string, string[]> = {
  "/home/user": ["projects", "code", "work"],
  "/home/user/projects": ["proj-a", "proj-b"],
  "/home/user/code": ["fastestdevalive", "Fast-notes", "other", ".cache"],
  "/home/user/code/fastestdevalive": ["vibe-station"],
  "/home/user/work": ["cloned-repo"],
};

/** Mirrors the daemon's completion sort (A1a.8): dot-names last unless the typed
 *  prefix starts with a dot, then case-insensitive name order. */
function compareCompletionNames(a: string, b: string, dotTyped: boolean): number {
  const dotRank = (name: string) => (name.startsWith(".") && !dotTyped ? 1 : 0);
  return (
    dotRank(a) - dotRank(b) ||
    (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0) ||
    (a < b ? -1 : a > b ? 1 : 0)
  );
}

/** In-memory browser target API for mock mode and component tests. */
export function createMockBrowser() {
  const targets = new Map<string, BrowserTargetInfo>();
  const devTargets = new Map<string, string>();
  let seq = 0;

  const find = (id: string): BrowserTargetInfo => {
    const t = targets.get(id);
    if (!t) throw new ApiError("No such browser target", 404, "TARGET_NOT_FOUND");
    return t;
  };
  const encodePath = (p: string) =>
    p
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");

  return {
    async createBrowserTarget(body: CreateBrowserTargetRequest): Promise<BrowserTargetInfo> {
      const host = body.clientHost?.trim() || "127.0.0.1";
      const app = body.kind === "dev" && body.url ? new URL(body.url) : null;
      const appPath = app ? `${app.pathname}${app.search}${app.hash}` : "/";
      const devKey = app ? `${body.scopeKind} ${body.scopeId} ${app.origin}` : null;
      const reused = devKey ? targets.get(devTargets.get(devKey) ?? "") : undefined;
      if (reused) return { ...structuredClone(reused), url: `http://${host}:${reused.port}${appPath}` };
      seq += 1;
      const targetId = `mock-target-${seq}`;
      const token = `mock-token-${seq}`;
      const pathPrefix = body.kind === "dev" ? "" : `/${token}`;
      const port = 17420 + seq;
      const url =
        body.kind === "dev"
          ? `http://${host}:${port}${appPath}`
          : `http://${host}:${port}${pathPrefix}/${encodePath((body.path ?? "index.html").replace(/^\/+/, ""))}`;
      const info: BrowserTargetInfo = {
        targetId,
        kind: body.kind,
        scopeKind: body.scopeKind,
        scopeId: body.scopeId,
        port,
        token,
        url,
        pathPrefix,
        blockedAssets: 0,
        blockedOutside: 0,
        allowProject: false,
      };
      targets.set(targetId, info);
      if (devKey) devTargets.set(devKey, targetId);
      return structuredClone(info);
    },

    async getBrowserTarget(id: string): Promise<BrowserTargetInfo> {
      return structuredClone(find(id));
    },

    async listBrowserTargets(): Promise<BrowserTargetsResponse> {
      return { targets: [...targets.values()].map((t) => structuredClone(t)) };
    },

    async deleteBrowserTarget(id: string): Promise<void> {
      targets.delete(id);
    },

    async allowBrowserProject(id: string): Promise<AllowProjectResponse> {
      const t = find(id);
      t.allowProject = true;
      return { allowed: true };
    },

    async addBrowserTargetAssets(id: string, body: AddTargetAssetsRequest): Promise<AddTargetAssetsResponse> {
      find(id);
      return { added: body.paths.length, skippedDenied: 0 };
    },

    async saveBrowserScreenshot(body: SaveScreenshotRequest): Promise<SaveScreenshotResponse> {
      void body;
      seq += 1;
      return { path: `/mock/browser-shots/${seq}.png` };
    },

    async browserLocalAddresses(): Promise<BrowserLocalAddressesResponse> {
      return { addresses: [] };
    },

    async takeBrowserOpens(body: TakeBrowserOpensRequest): Promise<TakeBrowserOpensResponse> {
      void body;
      return { opens: [] };
    },

    async browserCommand(body: BrowserCommandRequest): Promise<BrowserCommandResponse> {
      return { requestId: "mock-command", ok: false, error: `no browser pane for ${body.command.type}` };
    },

    async reportBrowserCommandResult(body: BrowserCommandResultRequest): Promise<BrowserCommandResultAck> {
      void body;
      return { ok: true };
    },
  };
}

/** Optional seed overrides for `createMockApi`. Any array/field present
 *  replaces the built-in fake dataset; `simulateOutput` defaults to `true`.
 *  Used by the website demos to drive the real web-ui against a scripted
 *  in-memory dataset (see plan-hero-demos Decision 3). */
export interface MockSeed {
  projects?: Project[];
  worktrees?: Worktree[];
  modes?: Mode[];
  sessions?: Session[];
  oobeCompleted?: boolean;
  simulateOutput?: boolean;
  chat?: Record<string, NormalizedEvent[]>;
  tree?: Record<string, Record<string, TreeEntry[]>>;
  tunnel?: TunnelState;
  settings?: { themeId?: string; fileScrollMap?: FileScrollMap; enterIsSendNow?: boolean };
  /** Simulate an OLD daemon: only `pinned-all` is an ordered-list scope (any
   *  other scope answers 400 `invalid scope key`) and pin/unpin never touch
   *  the list. */
  legacyOrderedLists?: boolean;
  /** Add a space, a Vibe with a chat and memory, and a folder agent (dev-mock only). */
  revampDemo?: boolean;
}

// Mirrors the daemon's per-CLI `supports_json()` capability for the mock's
// `setSessionChannel` modeId gate (pi is terminal-only, review #16).
const CLI_SUPPORTS_JSON: Record<string, boolean> = {
  claude: true,
  cursor: true,
  opencode: true,
  codex: true,
  agy: true,
  pi: false,
};

export function createMockApi(seed: MockSeed = {}) {
  /** Daemon-persisted ordered id lists, keyed by scopeKey (pinned-order-sync). */
  const orderedLists = new Map<string, { itemIds: string[]; updatedAt: string }>();
  const legacyOrderedLists = seed.legacyOrderedLists === true;
  /** Old-daemon rejection of any scope but `pinned-all` (body has no `code`). */
  function assertOrderedScope(scopeKey: string): void {
    if (legacyOrderedLists && scopeKey !== "pinned-all") {
      throw new ApiError(
        JSON.stringify({
          error: `validation_error: invalid scope key '${scopeKey}' (expected 'pinned-all')`,
        }),
        400,
      );
    }
  }
  /** Strictly increasing pin stamps, so pins made in one tick never tie. */
  let lastPinStampMs = 0;
  function nextPinStamp(): string {
    lastPinStampMs = Math.max(Date.now(), lastPinStampMs + 1);
    return new Date(lastPinStampMs).toISOString();
  }
  /** Mirror of the daemon's `pin_to_top`: `[id] ++ pinned ids missing from the
   *  stored list (newest pin first, hidden included, superseded excluded) ++
   *  stored minus id`, capped at 500; emits only on a real change. Stored ids
   *  are kept as-is; like the daemon, ids of deleted items are dropped only
   *  when the result would exceed the 500 cap, then the tail is truncated. */
  function pinnedAllPrepend(id: string): void {
    if (legacyOrderedLists) return;
    const stored = orderedLists.get("pinned-all")?.itemIds ?? [];
    const storedSet = new Set(stored);
    const candidates: { at: string; id: string }[] = [];
    for (const w of worktrees) if (w.pinnedAt) candidates.push({ at: w.pinnedAt, id: w.id });
    for (const x of sessions) {
      if (!x.pinnedAt || x.worktreeId !== null || x.type !== "agent") continue;
      if (x.supersededBy && sessions.some((y) => y.id === x.supersededBy)) continue;
      candidates.push({ at: x.pinnedAt, id: x.id });
    }
    candidates.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    const head = [id, ...candidates.map((c) => c.id).filter((c) => c !== id && !storedSet.has(c))];
    let rest = stored.filter((x) => x !== id);
    if (head.length + rest.length > 500) {
      const live = new Set<string>([...worktrees.map((w) => w.id), ...sessions.map((x) => x.id)]);
      rest = rest.filter((x) => live.has(x));
    }
    const next = [...head, ...rest].slice(0, 500);
    if (next.length === stored.length && next.every((x, i) => x === stored[i])) return;
    writePinnedAll(next);
  }
  /** Mirror of `unpin_remove`: emits only when the id was listed. */
  function pinnedAllRemove(id: string): void {
    if (legacyOrderedLists) return;
    const stored = orderedLists.get("pinned-all")?.itemIds ?? [];
    if (!stored.includes(id)) return;
    writePinnedAll(stored.filter((x) => x !== id));
  }
  function writePinnedAll(itemIds: string[]): void {
    const updatedAt = nowIso();
    orderedLists.set("pinned-all", { itemIds, updatedAt });
    emit({ type: "orderedList:updated", scopeKey: "pinned-all", itemIds: [...itemIds], updatedAt });
  }
  /** Session ids whose in-flight mock summary wait has been cancelled. */
  const pendingResetCancels = new Map<string, boolean>();
  /** In-memory settings mirror (themeId/markdownStyle) — persisted across
   *  `updateSettings` calls within a single mock instance so `getSettings`
   *  reflects a prior PATCH, mirroring the real daemon. */
  const mockSettings: {
    themeId?: string;
    markdownStyle?: MarkdownStyle;
    defaultChannelByCli?: Record<string, "tmux" | "json">;
    fileScrollMap?: FileScrollMap;
    compactToolBlocks?: boolean;
    enterIsSendNow?: boolean;
    permissions?: SettingsPermissions;
  } = {};
  const sessionPermissionsMap = new Map<string, { choice: PermissionChoice; allowedKinds: ToolKind[]; rev: number }>();
  let connState: ConnectionState = "online";
  const connListeners = new Set<(s: ConnectionState) => void>();
  if (seed.settings?.themeId !== undefined) {
    mockSettings.themeId = seed.settings.themeId;
  }
  if (seed.settings?.fileScrollMap !== undefined) {
    mockSettings.fileScrollMap = seed.settings.fileScrollMap;
  }
  if (seed.settings?.enterIsSendNow !== undefined) {
    mockSettings.enterIsSendNow = seed.settings.enterIsSendNow;
  }
  /** In-memory tunnel status (seedable; default disabled, mirroring the daemon stub). */
  const tunnelState: TunnelState = seed.tunnel ?? { enabled: false, tunnelUrl: null };

  /** In-memory network access flag (default disabled). */
  let mockNetworkAccess = false;

  /** In-memory OOBE onboarding state (Phase 3) — mirrored within a single mock
   *  instance so `getOobeState` reflects prior `confirmOobeStep1`/`completeOobe`. */
  const oobeState: OobeState = {
    // A `?mcp=` link goes straight to the app.
    completed: seed.oobeCompleted ?? mockMcpScenarioFromUrl() !== null,
    currentStep: 1,
    defaultProjectsDir: "/mock/projects",
    vstHome: "/mock/home/.vibe-station",
  };

  const projects: Project[] = seed.projects ?? [
    {
      id: "proj-a",
      name: "Proj A",
      path: "/home/dev/proj-a",
      prefix: "pa",
      isGit: true,
      defaultBranch: "main",
      createdAt: nowIso(),
      hidden: false,
      lspEnabled: false,
    },
    {
      id: "proj-b",
      name: "Proj B",
      path: "/home/dev/proj-b",
      prefix: "pb",
      isGit: true,
      defaultBranch: "develop",
      createdAt: nowIso(),
      hidden: false,
      lspEnabled: false,
    },
  ];

  const worktrees: Worktree[] = seed.worktrees ?? [
    {
      id: "wt-1",
      projectId: "proj-a",
      branch: "wt-1",
      baseBranch: "main",
      baseSha: "abc123",
      createdAt: nowIso(),
      pinnedAt: null,
      hiddenAt: null,
      sortOrder: 1,
      lspEnabled: false,
    },
    {
      id: "wt-2",
      projectId: "proj-a",
      branch: "wt-2",
      baseBranch: "main",
      baseSha: "def456",
      createdAt: nowIso(),
      pinnedAt: null,
      hiddenAt: null,
      sortOrder: 2,
      lspEnabled: false,
    },
    {
      id: "wt-3",
      projectId: "proj-b",
      branch: "wt-main",
      baseBranch: "develop",
      baseSha: "fed789",
      createdAt: nowIso(),
      pinnedAt: null,
      hiddenAt: null,
      sortOrder: 1,
      lspEnabled: false,
    },
  ];

  const modes: Mode[] = seed.modes ?? [
    {
      id: "mode-1",
      name: "Bugfix",
      cli: "claude",
      context: PRESET_BUG_FIX_TEXT,
      presetId: "bug-fix-with-pr",
      icon: "claude",
    },
    {
      id: "mode-2",
      name: "Plan",
      cli: "cursor",
      context: PRESET_PLANNING_TEXT,
      presetId: "planning-no-pr",
      icon: "cursor",
    },
  ];

  const sessions: Session[] = seed.sessions ?? [
    {
      id: "sess-main",
      worktreeId: "wt-1",
      projectId: "proj-a",
      dir: "",
      cli: "claude",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "working",
      lifecycleState: "working",
      tmuxName: "sess-main",
      createdAt: nowIso(),
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 1,
    },
    {
      id: "sess-agent2",
      worktreeId: "wt-1",
      projectId: "proj-a",
      dir: "",
      cli: "cursor",
      modeId: "mode-2",
      type: "agent",
      name: "agent-2",
      isMain: false,
      state: "idle",
      lifecycleState: "idle",
      tmuxName: "sess-agent2",
      createdAt: nowIso(),
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 2,
    },
    {
      id: "sess-term1",
      worktreeId: "wt-1",
      projectId: "proj-a",
      dir: "",
      cli: null,
      modeId: null,
      type: "terminal",
      name: "term-1",
      isMain: false,
      state: "working",
      lifecycleState: "working",
      tmuxName: "sess-term1",
      createdAt: nowIso(),
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 3,
    },
    {
      id: "sess-wt2-main",
      worktreeId: "wt-2",
      projectId: "proj-a",
      dir: "",
      cli: "claude",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "done",
      lifecycleState: "done",
      tmuxName: "sess-wt2-main",
      createdAt: nowIso(),
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 1,
    },
    {
      id: "sess-wt3-main",
      worktreeId: "wt-3",
      projectId: "proj-b",
      dir: "",
      cli: "claude",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "idle",
      lifecycleState: "idle",
      tmuxName: "sess-wt3-main",
      createdAt: nowIso(),
      lastTurnEndedAt: null,
      lastViewedAt: null,
      sortOrder: 1,
    },
  ];

  // `?mcp=agentask`: a Rich Chat agent that a connected MCP app started is waiting for approval.
  const mcpAgentAsk = mockMcpScenarioFromUrl() === "agentask";
  if (mcpAgentAsk) {
    const agent = sessions.find((x) => x.id === "sess-agent2");
    if (agent) Object.assign(agent, { channel: "json", pendingApprovals: 1 });
  }

  /** Simulated file tree per worktree root path */
  const treeStore: Record<string, Record<string, TreeEntry[]>> = seed.tree ?? {
    "wt-1": {
      "": [
        { name: "src", path: "src", type: "dir" },
        { name: "README.md", path: "README.md", type: "file" },
        { name: ".env.local", path: ".env.local", type: "file" },
      ],
      src: [
        { name: "App.tsx", path: "src/App.tsx", type: "file" },
        { name: "main.tsx", path: "src/main.tsx", type: "file" },
        { name: "diagram.md", path: "src/diagram.md", type: "file" },
      ],
    },
    "wt-2": {
      "": [{ name: "index.ts", path: "index.ts", type: "file" }],
    },
    "wt-3": {
      "": [{ name: "pkg", path: "pkg", type: "dir" }],
      pkg: [{ name: "mod.go", path: "pkg/mod.go", type: "file" }],
    },
  };

  /** Flat list of file paths for a worktree, walked from the mock tree. */
  const mockWorktreeFiles = (worktreeId: string): string[] => {
    const out: string[] = [];
    const visited = new Set<string>();
    const walk = (dir: string) => {
      if (visited.has(dir)) return;
      visited.add(dir);
      for (const e of treeStore[worktreeId]?.[dir] ?? []) {
        if (e.type === "dir") walk(e.path);
        else out.push(e.path);
      }
    };
    walk("");
    return out;
  };

  const fileContents: Record<string, string> = {
    "README.md": `# Demo\n\n- item one\n- item two\n\n\`\`\`mermaid\ngraph LR\n  A-->B\n\`\`\`\n`,
    "src/App.tsx": `export function App() {\n  return <div>hello</div>;\n}\n`,
    "src/main.tsx": `import { createRoot } from "react-dom/client";\n`,
    "src/diagram.md": `# Flow\n\n\`\`\`mermaid\nflowchart TD\n  Start --> End\n\`\`\`\n`,
    "index.ts": `export const x = 1;\n`,
    "pkg/mod.go": `package pkg\n`,
  };

  const unifiedDiffs: Record<string, string> = {
    "src/App.tsx": `diff --git a/src/App.tsx b/src/App.tsx\nindex 111..222 100644\n--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1,3 +1,4 @@\n export function App() {\n+  const x = 1;\n   return <div>hello</div>;\n }\n`,
    "README.md": `diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n # Demo\n+added line\n`,
  };

  /** In-memory durable open-file set per worktree/project id (mock of the
   *  daemon's `openFiles` column), used by listOpenFiles/openFileDurable/closeFileDurable. */
  const mockOpenFiles: Record<string, Set<string>> = {};

  const detectedMachine: Machine = {
    id: "mock-machine",
    name: "Mock machine",
    nameSource: "detected",
    kind: "mini",
    kindSource: "detected",
    os: "macOS",
    osVersion: "15.0",
    arch: "aarch64",
  };
  let machine: Machine = { ...detectedMachine };
  const listeners = new Map<string, Set<(ev: WSEvent) => void>>();
  const outputTimers = new Map<string, ReturnType<typeof setInterval>>();
  const subscribed = new Set<string>();

  function emit(ev: WSEvent) {
    for (const l of listeners.get("*") ?? []) l(ev);
    for (const l of listeners.get(ev.type) ?? []) l(ev);
  }

  const revampCtx = { emit, sessions, worktrees, nowIso };
  const foldersMock = createFoldersMock(revampCtx);
  const spacesMock = createSpacesMock(revampCtx, (id) => foldersMock.dropSpaceLayout(id));
  /** Shared tail of every session create: folder, subagent parent, space joins, broadcasts. */
  function registerSession(
    sess: Session,
    opts: { dir?: string; spaceId?: string; sourceAgentId?: string; mode?: string } = {},
  ): void {
    const parent = opts.sourceAgentId ? sessions.find((x) => x.id === opts.sourceAgentId) : undefined;
    const dir = opts.dir ?? parent?.dir;
    if (dir) sess.dir = dir;
    if (parent) sess.parentSessionId = parent.id;
    sessions.push(sess);
    emit({
      type: "session:created",
      sessionId: sess.id,
      worktreeId: sess.worktreeId,
      projectId: sess.projectId,
      ...(sess.vibeId ? { vibeId: sess.vibeId } : {}),
      sessionType: sess.type,
      mode: opts.mode,
      snapshot: sess,
      ...(parent ? { parentSessionId: parent.id } : {}),
    });
    for (const spaceId of parent ? spacesMock.spaceIdsOf(parent.id) : []) spacesMock.sessionsChanged(spaceId, sess.id);
    spacesMock.sessionsChanged(opts.spaceId, sess.id);
    foldersMock.sessionsChanged(sess);
  }
  const vibesMock = createVibesMock(revampCtx, {
    addSession: (sess, spaceId) => registerSession(sess, { spaceId }),
    removeSession: (id) => {
      const i = sessions.findIndex((x) => x.id === id);
      if (i < 0) return;
      const [gone] = sessions.splice(i, 1);
      emit({ type: "session:deleted", sessionId: id });
      spacesMock.sessionsChanged();
      foldersMock.sessionsChanged(gone!);
    },
  });

  /** Per-session scheduled-send state (mock of the daemon's `scheduled_messages`
   *  rows). Mutated by the schedule calls below and by `mockSetScheduleSnapshot`
   *  (the dev state simulator), and pushed as `session:scheduled`. */
  const scheduleState = new Map<string, ScheduleSnapshot>();
  function scheduleOf(sessionId: string): ScheduleSnapshot {
    let snap = scheduleState.get(sessionId);
    if (!snap) {
      snap = { scheduledSends: [], scheduledFailed: [], scheduledSent: [] };
      scheduleState.set(sessionId, snap);
    }
    return snap;
  }
  function pushSchedule(sessionId: string) {
    const snap = scheduleOf(sessionId);
    emit({
      type: "session:scheduled",
      sessionId,
      scheduledSends: structuredClone(snap.scheduledSends),
      scheduledFailed: structuredClone(snap.scheduledFailed),
      scheduledTurnIds: [],
      scheduledSent: structuredClone(snap.scheduledSent),
    });
  }
  /** A Terminal (tmux) agent schedules into its pane; everything else is Rich Chat. */
  function scheduleChannelOf(sessionId: string): "json" | "tmux" {
    const ch = sessions.find((x) => x.id === sessionId)?.channel;
    return ch === "json" ? "json" : "tmux";
  }
  function mockScheduleError(message: string, status: number, code: string): ApiError {
    return new ApiError(JSON.stringify({ error: message, code }), status, code);
  }

  function startOutputSimulation(sessionId: string) {
    if (seed.simulateOutput === false) return;
    if (outputTimers.has(sessionId)) return;
    let n = 0;
    const id = setInterval(() => {
      if (!subscribed.has(sessionId)) return;
      n += 1;
      emit({
        type: "session:output",
        sessionId,
        chunk: `[mock ${sessionId}] line ${n}\r\n`,
      });
      if (n >= 5) {
        clearInterval(id);
        outputTimers.delete(sessionId);
      }
    }, 400);
    outputTimers.set(sessionId, id);
  }

  /** Test hook: force session to exited */
  function simulateExit(sessionId: string) {
    const s = sessions.find((x) => x.id === sessionId);
    if (!s) return;
    s.state = "exited";
    s.lifecycleState = "exited";
    emit({ type: "session:exited", sessionId, exitCode: 1 });
    emit({ type: "session:state", sessionId, state: "exited" });
  }

  let daemonDown = false;

  /** In-memory JSON-chat transcripts keyed by sessionId (replayed on openChat). */
  const chatTranscripts = new Map<string, NormalizedEvent[]>();
  if (seed.chat) {
    for (const [sessionId, events] of Object.entries(seed.chat)) {
      chatTranscripts.set(sessionId, structuredClone(events));
    }
  }
  let mockTurnSeq = 0;
  /** `sessionId:clientMessageId` → the first send's result (daemon-style idempotency). */
  const sentByClientId = new Map<string, SendChatResponse>();
  let mockTaskRev = 0;

  const commentScopeName = (scopeId: string) => {
    const wt = worktrees.find((w) => w.id === scopeId);
    return wt?.branch ?? projects.find((p) => p.id === scopeId)?.name ?? scopeId;
  };
  const mockComments = createMockCommentThreads(emit, commentScopeName, (scopeId) =>
    sessions.filter((x) => x.worktreeId === scopeId || (x.projectId === scopeId && !x.worktreeId)),
  );
  const commentSends = mockComments.__commentThreads;
  /** Queued Rich Chat turns carrying comments (turn id -> send id). */
  const queuedSends = new Map<string, string>();

  const api = {
    ...createMockArtifacts(emit, (scopeId) =>
      sessions.filter((x) => x.worktreeId === scopeId && x.type === "agent").map((x) => x.id),
    ),
    ...mockComments,
    ...createMockBrowser(),
    ...createMockAccounts(emit),
    ...createMockDraftText(emit),
    ...createMockMediaClient(),
    ...createMockDevices(emit),
    ...createMockMcp(emit),
    ...createMockDashboardLayout(emit, { knownWorktreeIds: () => new Set(worktrees.map((w) => w.id)) }),

    __test: {
      simulateExit,
      emit,
      /** An agent answers a comment thread, as `vst comment reply|resolve` does. */
      agentReply: commentSends.agentReply,
      setDaemonDown(v: boolean) {
        daemonDown = v;
      },
      /** Seed the mock's server-side settings (e.g. a pre-set `themeId`) so
       *  tests can control what `GET /settings` returns. */
      setSettings(patch: Partial<Settings>) {
        if (patch.themeId !== undefined) mockSettings.themeId = patch.themeId;
        if (patch.markdownStyle !== undefined) mockSettings.markdownStyle = patch.markdownStyle;
        if (patch.fileScrollMap !== undefined) mockSettings.fileScrollMap = patch.fileScrollMap;
        if (patch.compactToolBlocks !== undefined) mockSettings.compactToolBlocks = patch.compactToolBlocks;
        if (patch.enterIsSendNow !== undefined) mockSettings.enterIsSendNow = patch.enterIsSendNow;
      },
      /** Push an event into a mock transcript (for chat:replay in tests). */
      pushChatEvent(sessionId: string, event: NormalizedEvent) {
        const list = chatTranscripts.get(sessionId) ?? [];
        list.push(event);
        chatTranscripts.set(sessionId, list);
      },
      /** Replace the mock's mode list wholesale (test hook — lets tests seed the
       *  exact bundle-mode state CliDetectionPanel derives its missing-count
       *  from). Mirrors the server-recomputed mode list after a bundle call. */
      seedModes(next: Mode[]) {
        modes.splice(0, modes.length, ...next);
      },
      /** Add a session to the mock's own `sessions` array so `listSessions()`
       *  keeps it (test + website-demo hook; no event is emitted). */
      addSession(s: Session) {
        sessions.push(structuredClone(s));
        return s;
      },
      /** Remove a session from the mock's `sessions` array by id, together
       *  with its chat transcript (no event). */
      removeSession(id: string) {
        const i = sessions.findIndex((x) => x.id === id);
        if (i >= 0) sessions.splice(i, 1);
        chatTranscripts.delete(id);
      },
    },

    async health(): Promise<HealthResponse> {
      if (daemonDown) {
        throw new ApiError("unreachable", 0);
      }
      return { ok: true, version: "0.0.0-mock", port: 7421, bootId: "mock-boot", machineId: machine.id };
    },

    async listProjects(): Promise<Project[]> {
      return structuredClone(projects);
    },

    async addProject(body: AddProjectBody): Promise<AddProjectResponse> {
      const id = body.name ?? body.path.split("/").pop() ?? "new-project";
      const newProject: Project = {
        id,
        name: body.name ?? id,
        path: body.path,
        prefix: id.slice(0, 4),
        isGit: true, // mock assumes git
        defaultBranch: "main",
        createdAt: nowIso(),
        hidden: false,
        lspEnabled: false,
      };
      projects.push(newProject);
      emit({ type: "project:created", project: structuredClone(newProject) });
      return structuredClone(newProject);
    },

    async deleteProject(_id: string): Promise<{ ok: true }> {
      emit({ type: "project:deleted", projectId: _id });
      return { ok: true };
    },

    async hideProject(id: string): Promise<{ ok: true; project: Project }> {
      const project = projects.find((p) => p.id === id);
      if (!project) throw new ApiError("not found", 404);
      if (!project.hidden) {
        project.hidden = true;
        emit({ type: "project:updated", project: structuredClone(project) });
      }
      return { ok: true, project: structuredClone(project) };
    },

    async unhideProject(id: string): Promise<{ ok: true; project: Project }> {
      const project = projects.find((p) => p.id === id);
      if (!project) throw new ApiError("not found", 404);
      if (project.hidden) {
        project.hidden = false;
        emit({ type: "project:updated", project: structuredClone(project) });
      }
      return { ok: true, project: structuredClone(project) };
    },

    async setProjectLspEnabled(id: string, enabled: boolean): Promise<Project> {
      const project = projects.find((p) => p.id === id);
      if (!project) throw new ApiError("not found", 404);
      project.lspEnabled = enabled;
      emit({ type: "project:updated", project: structuredClone(project) });
      return structuredClone(project);
    },

    async listWorktrees(projectId?: string): Promise<Worktree[]> {
      return structuredClone(projectId ? worktrees.filter((w) => w.projectId === projectId) : worktrees);
    },

    async listProjectBranches(projectId: string): Promise<ProjectBranchesResponse> {
      const project = projects.find((p) => p.id === projectId);
      if (!project) throw new ApiError("not found", 404);
      // Non-git projects return empty branches
      if (!project.isGit) {
        return { branches: [], defaultBranch: "" };
      }
      // Derive a stable branch set: the project default plus any branches its
      // worktrees were based on, deduped with the default listed first.
      const defaultBranch = project.defaultBranch ?? "main";
      const others = worktrees
        .filter((w) => w.projectId === projectId)
        .map((w) => w.baseBranch);
      const branches = [...new Set([defaultBranch, ...others, "feature/example"])].filter(Boolean) as string[];
      return { branches, defaultBranch };
    },

    async gitInitProject(
      projectId: string,
    ): Promise<{ ok: true; isGit: true; defaultBranch: string | null }> {
      const project = projects.find((p) => p.id === projectId);
      if (!project) throw new ApiError("not found", 404);
      project.isGit = true;
      project.defaultBranch = project.defaultBranch ?? "main";
      return { ok: true, isGit: true, defaultBranch: project.defaultBranch };
    },

    async createWorktree(body: CreateWorktreeBody): Promise<Worktree> {
      const wtId = `wt-${Date.now()}`;
      // The daemon always mints a main agent session with the worktree; the
      // mock used to point `mainSessionId` at a non-existent `${wtId}-m` row.
      // Create it for real so an explicit `accountId` (and the channel) lands
      // on the session the daemon would put it on.
      const mainSession: Session = {
        id: `sess-main-${Date.now()}`,
        worktreeId: wtId,
        projectId: body.projectId,
        modeId: body.modeId ?? null,
        cli: body.cli ?? null,
        type: "agent",
        name: null,
        isMain: true,
        state: "working",
        lifecycleState: "working",
        tmuxName: `tmux-${Date.now()}`,
        ...(body.channel ? { channel: body.channel } : {}),
        // Mirrors the daemon's stored shape: an explicit "system" pick is the
        // absence of an account id (the System login). The mock stores the id
        // it was given — id/label resolution is the server's job.
        ...(body.accountId && body.accountId !== "system" ? { accountId: body.accountId } : {}),
        createdAt: nowIso(),
        sortOrder: Date.now(),
      };
      const wt: Worktree = {
        id: wtId,
        projectId: body.projectId,
        // Mirrors the daemon's branch-name-optional fallback for a blank
        // branch input (a real slug-from-prompt derivation isn't worth
        // reimplementing in the mock — the placeholder form is enough to
        // exercise the UI path).
        branch: body.branch?.trim() || `wip/${wtId}`,
        baseBranch: body.baseBranch ?? "main",
        baseSha: "mock-base-sha",
        createdAt: nowIso(),
        pinnedAt: null,
        hiddenAt: null,
        mainSessionId: mainSession.id,
        lspEnabled: false,
      };
      worktrees.push(wt);
      treeStore[wt.id] = {
        "": [],
      };
      sessions.push(mainSession);
      emit({ type: "worktree:created", worktree: wt });
      emit({
        type: "session:created",
        sessionId: mainSession.id,
        worktreeId: wt.id,
        projectId: wt.projectId,
        sessionType: "agent",
        mode: body.modeId,
        snapshot: mainSession,
      });
      return structuredClone(wt);
    },

    async deleteWorktree(id: string, opts?: { enforceDone?: boolean }): Promise<{ ok: true }> {
      const idx = worktrees.findIndex((w) => w.id === id);
      if (idx === -1) throw new ApiError("not found", 404);
      const wt = worktrees[idx]!;
      // Mirrors the daemon: the done guard is opt-in (Settings → Storage only).
      if (opts?.enforceDone) {
        const wtSessions = sessions.filter((s) => s.worktreeId === wt.id);
        const notDone = wtSessions.filter((s) =>
          s.type === "agent"
            ? s.state !== "done"
            : s.state !== "done" && s.state !== "exited",
        );
        if (notDone.length > 0) {
          throw new ApiError(
            JSON.stringify({ error: "worktree_not_done", sessions: notDone.map((s) => s.id) }),
            409,
          );
        }
      }
      worktrees.splice(idx, 1);
      for (let i = sessions.length - 1; i >= 0; i--) {
        if (sessions[i]!.worktreeId === id) sessions.splice(i, 1);
      }
      delete treeStore[id];
      emit({ type: "worktree:deleted", worktreeId: id });
      return { ok: true };
    },

    async getPendingFileOpens(_worktreeId: string): Promise<{ paths: string[] }> {
      return { paths: [] };
    },

    async clearPendingFileOpens(_worktreeId: string): Promise<{ ok: true }> {
      return { ok: true };
    },

    async getDiskUsage(): Promise<DiskUsageResponse> {
      const TOTAL = 100 * 1024 * 1024 * 1024; // 100 GB
      const USED = 52 * 1024 * 1024 * 1024;   // 52 GB
      return {
        device: {
          totalBytes: TOTAL,
          usedBytes: USED,
          availableBytes: TOTAL - USED,
          mountPoint: "~/.vibe-station",
        },
        worktrees: worktrees.map((wt, i) => ({
          id: wt.id,
          diskBytes: (i + 1) * 400 * 1024 * 1024, // 400 MB, 800 MB, ...
        })),
      };
    },

    async getLspLanguages(): Promise<LspLanguageSurveyResponse> {
      return {
        languages: [
          { language: "rust", displayName: "Rust", command: "rust-analyzer", installedOnHost: true, installCommand: null, installNote: null },
          { language: "go", displayName: "Go", command: "gopls", installedOnHost: true, installCommand: null, installNote: null },
          { language: "python", displayName: "Python", command: "pyright-langserver", installedOnHost: false, installCommand: "npm install -g pyright", installNote: null },
          { language: "typescript", displayName: "TypeScript / JavaScript", command: "typescript-language-server", installedOnHost: false, installCommand: "npm install -g typescript-language-server typescript", installNote: null },
          { language: "cpp", displayName: "C / C++", command: "clangd", installedOnHost: false, installCommand: null, installNote: "Debian/Ubuntu: apt install clangd — macOS: brew install llvm (adds clangd to PATH via llvm/bin)" },
          { language: "zig", displayName: "Zig", command: "zls", installedOnHost: false, installCommand: null, installNote: "See https://github.com/zigtools/zls#installation" },
          { language: "latex", displayName: "LaTeX", command: "texlab", installedOnHost: false, installCommand: "cargo install texlab", installNote: "macOS alternative: brew install texlab" },
          { language: "kotlin", displayName: "Kotlin", command: "kotlin-lsp", installedOnHost: false, installCommand: null, installNote: "macOS: brew install JetBrains/utils/kotlin-lsp — Linux/Windows: download the standalone archive from https://github.com/Kotlin/kotlin-lsp/releases and put bin/intellij-server on PATH as kotlin-lsp" },
          { language: "bash", displayName: "Bash", command: "bash-language-server", installedOnHost: false, installCommand: "npm install -g bash-language-server", installNote: null },
          { language: "lua", displayName: "Lua", command: "lua-language-server", installedOnHost: false, installCommand: null, installNote: "macOS: brew install lua-language-server — Linux: see https://github.com/LuaLS/lua-language-server#installation" },
          { language: "ruby", displayName: "Ruby", command: "solargraph", installedOnHost: false, installCommand: "gem install solargraph", installNote: null },
          { language: "java", displayName: "Java", command: "jdtls", installedOnHost: false, installCommand: null, installNote: "brew install jdtls, or see https://github.com/eclipse-jdtls/eclipse.jdt.ls" },
          { language: "csharp", displayName: "C#", command: "omnisharp", installedOnHost: false, installCommand: null, installNote: "brew install omnisharp, or see https://github.com/OmniSharp/omnisharp-roslyn#installation" },
          { language: "html", displayName: "HTML", command: "vscode-html-language-server", installedOnHost: false, installCommand: "npm install -g vscode-langservers-extracted", installNote: null },
          { language: "css", displayName: "CSS", command: "vscode-css-language-server", installedOnHost: false, installCommand: "npm install -g vscode-langservers-extracted", installNote: null },
          { language: "json", displayName: "JSON", command: "vscode-json-language-server", installedOnHost: false, installCommand: "npm install -g vscode-langservers-extracted", installNote: null },
        ],
      };
    },

    async markWorktreeDone(
      id: string,
    ): Promise<{ ok: true; updated: number; terminalsReleased: number }> {
      const wtExists = worktrees.some((w) => w.id === id);
      if (!wtExists) throw new ApiError("not found", 404);
      let updated = 0;
      let terminalsReleased = 0;
      // Mirrors the daemon: agents → done, terminals → exited (their processes
      // are released too, which the mock has no equivalent of).
      for (const s of sessions.filter((x) => x.worktreeId === id)) {
        if (s.type === "agent") {
          if (s.lifecycleState === "done") continue;
          s.state = "done";
          s.lifecycleState = "done";
          emit({ type: "session:state", sessionId: s.id, state: "done" });
          updated += 1;
        } else {
          if (s.lifecycleState === "exited") continue;
          s.state = "exited";
          s.lifecycleState = "exited";
          emit({ type: "session:state", sessionId: s.id, state: "exited" });
          terminalsReleased += 1;
        }
      }
      return { ok: true, updated, terminalsReleased };
    },

    async pinWorktree(id: string): Promise<{ ok: true; worktree: Worktree }> {
      const wt = worktrees.find((w) => w.id === id);
      if (!wt) throw new ApiError("not found", 404);
      if (wt.pinnedAt == null) {
        wt.pinnedAt = nextPinStamp();
        pinnedAllPrepend(wt.id); // list event first, like the daemon
        emit({ type: "worktree:updated", worktree: structuredClone(wt) });
      }
      return { ok: true, worktree: structuredClone(wt) };
    },

    async unpinWorktree(id: string): Promise<{ ok: true; worktree: Worktree }> {
      const wt = worktrees.find((w) => w.id === id);
      if (!wt) throw new ApiError("not found", 404);
      if (wt.pinnedAt != null) {
        wt.pinnedAt = null;
        pinnedAllRemove(wt.id);
        emit({ type: "worktree:updated", worktree: structuredClone(wt) });
      }
      return { ok: true, worktree: structuredClone(wt) };
    },

    async hideWorktree(id: string): Promise<{ ok: true; worktree: Worktree }> {
      const wt = worktrees.find((w) => w.id === id);
      if (!wt) throw new ApiError("not found", 404);
      if (wt.hiddenAt == null) {
        wt.hiddenAt = new Date().toISOString();
        wt.pinnedAt = null; // hide implies unpin, mirrors the daemon route
        emit({ type: "worktree:updated", worktree: structuredClone(wt) });
      }
      return { ok: true, worktree: structuredClone(wt) };
    },

    async unhideWorktree(id: string): Promise<{ ok: true; worktree: Worktree }> {
      const wt = worktrees.find((w) => w.id === id);
      if (!wt) throw new ApiError("not found", 404);
      if (wt.hiddenAt != null) {
        wt.hiddenAt = null;
        emit({ type: "worktree:updated", worktree: structuredClone(wt) });
      }
      return { ok: true, worktree: structuredClone(wt) };
    },

    async setWorktreeLspEnabled(id: string, enabled: boolean): Promise<Worktree> {
      const wt = worktrees.find((w) => w.id === id);
      if (!wt) throw new ApiError("not found", 404);
      wt.lspEnabled = enabled;
      emit({ type: "worktree:updated", worktree: structuredClone(wt) });
      return structuredClone(wt);
    },

    async renameWorktree(id: string, name: string): Promise<{ ok: true; name: string | null }> {
      const wt = worktrees.find((w) => w.id === id);
      if (!wt) throw new ApiError("not found", 404);
      const value = name.trim() === "" ? null : name.trim().slice(0, 60);
      wt.name = value;
      emit({ type: "worktree:updated", worktree: structuredClone(wt) });
      return { ok: true, name: value };
    },

    async reorderWorktree(id: string, sortOrder: number): Promise<{ ok: true; sortOrder: number }> {
      const wt = worktrees.find((w) => w.id === id);
      if (!wt) throw new ApiError("not found", 404);
      wt.sortOrder = sortOrder;
      emit({ type: "worktree:updated", worktree: structuredClone(wt) });
      return { ok: true, sortOrder };
    },

    async patchWorktreePermissions(
      id: string,
      permissionChoice: PermissionChoice,
    ): Promise<PermissionChangeResult> {
      const wt = worktrees.find((w) => w.id === id);
      if (!wt) throw new ApiError("not found", 404);
      wt.permissionChoice = permissionChoice;
      emit({ type: "worktree:updated", worktree: structuredClone(wt) });
      return { permissionChoice, cannotAsk: 0, waiting: 0 };
    },

    async setWorktreeOrder(projectId: string, ids: string[]): Promise<WorktreeOrderResult> {
      // Mirrors the server: listed ids get 0..n-1; an unknown id rejects with nothing written.
      const wts = ids.map((id) => worktrees.find((w) => w.id === id && w.projectId === projectId));
      const drafts = ids.map((id) => sessions.find((x) => x.id === id && x.projectId === projectId && x.state === "drafting"));
      if (ids.some((_, i) => !wts[i] && !drafts[i])) throw new ApiError("bad request", 400);
      ids.forEach((id, i) => {
        const wt = wts[i];
        if (wt) {
          wt.sortOrder = i;
          emit({ type: "worktree:updated", worktree: structuredClone(wt) });
        } else {
          drafts[i]!.sortOrder = i;
          emit({ type: "session:updated", sessionId: id, sortOrder: i });
        }
      });
      return { ok: true };
    },

    async getOrderedList(scopeKey: string): Promise<{ scopeKey: string; itemIds: string[]; updatedAt: string | null }> {
      assertOrderedScope(scopeKey);
      const row = orderedLists.get(scopeKey);
      return row
        ? { scopeKey, itemIds: [...row.itemIds], updatedAt: row.updatedAt }
        : { scopeKey, itemIds: [], updatedAt: null };
    },

    async setOrderedList(
      scopeKey: string,
      itemIds: string[],
    ): Promise<{ ok: true; scopeKey: string; itemIds: string[]; updatedAt: string }> {
      assertOrderedScope(scopeKey);
      const updatedAt = nowIso();
      orderedLists.set(scopeKey, { itemIds: [...itemIds], updatedAt });
      emit({ type: "orderedList:updated", scopeKey, itemIds: [...itemIds], updatedAt });
      return { ok: true, scopeKey, itemIds: [...itemIds], updatedAt };
    },

    async listSessions(worktreeId?: string): Promise<Session[]> {
      return structuredClone(worktreeId ? sessions.filter((s) => s.worktreeId === worktreeId) : sessions);
    },

    async createSession(body: CreateSessionBody): Promise<Session> {
      if (body.onlyIfNone && body.type === "terminal") {
        const live = sessions.find(
          (s) =>
            s.worktreeId === body.worktreeId &&
            s.type === "terminal" &&
            s.state !== "exited" &&
            s.state !== "done" &&
            s.archivedAt == null,
        );
        if (live) return structuredClone(live);
      }
      const wt = worktrees.find((w) => w.id === body.worktreeId);
      const wtSessions = sessions.filter((s) => s.worktreeId === body.worktreeId);
      const nextAgent = wtSessions.filter((s) => s.type === "agent" && !s.isMain).length + 1;
      const nextTerm = wtSessions.filter((s) => s.type === "terminal").length + 1;
      const termName =
        body.type === "terminal"
          ? (body.name?.trim() || `Terminal ${nextTerm}`)
          : undefined;
      const sess: Session = {
        id: `sess-${Date.now()}`,
        worktreeId: body.worktreeId,
        projectId: wt?.projectId ?? "proj-a",
        modeId: body.modeId,
        type: body.type,
        name: termName ?? `agent-${nextAgent}`,
        isMain: false,
        state: "working",
        lifecycleState: "working",
        tmuxName: `tmux-${Date.now()}`,
        createdAt: nowIso(),
        sortOrder: Date.now(),
      };
      registerSession(sess, { ...body, mode: typeof body.modeId === "string" ? body.modeId : undefined });
      return structuredClone(sess);
    },

    async createDraftSession(body: CreateDraftSessionBody): Promise<Session> {
      const projectId = body.projectId ?? (body.worktreeId ? worktrees.find((w) => w.id === body.worktreeId)?.projectId ?? null : null);
      const sess: Session = {
        id: `sess-draft-${Date.now()}`,
        worktreeId: body.worktreeId ?? null,
        projectId: projectId ?? null,
        modeId: body.draftConfig.modeId ?? null,
        type: body.type,
        name: null,
        isMain: false,
        state: "drafting",
        lifecycleState: "drafting",
        tmuxName: "",
        draftPrompt: "",
        draftConfig: body.draftConfig,
        createdAt: nowIso(),
        sortOrder: Date.now(),
      };
      registerSession(sess, { dir: body.draftConfig.dir, mode: sess.modeId ?? undefined });
      return structuredClone(sess);
    },

    async updateDraft(
      id: string,
      body: { draftPrompt?: string; draftConfig?: DraftConfig },
      _opts?: { keepalive?: boolean },
    ): Promise<{ ok: true; name: string | null }> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("Session not found", 404);
      if (s.lifecycleState !== "drafting") throw new ApiError("Session not in drafting state", 403);
      if (body.draftPrompt !== undefined) s.draftPrompt = body.draftPrompt;
      if (body.draftConfig !== undefined) s.draftConfig = body.draftConfig;
      const trimmed = (s.draftPrompt ?? "").trim();
      const name = trimmed ? trimmed.split(/\s+/).slice(0, 5).join(" ") || null : null;
      s.name = name;
      return { ok: true, name };
    },

    async startDraft(
      id: string,
      body: { draftPrompt: string; draftConfig: DraftConfig; threadIds?: string[] },
    ): Promise<StartDraftResult> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("Session not found", 404);
      if (!body.draftPrompt.trim() && !body.threadIds?.length) throw new ApiError("Draft prompt is empty", 400);
      if (s.lifecycleState !== "drafting") throw new ApiError("Session not in drafting state", 403);
      if (body.threadIds?.length) commentSends.send(id, body.threadIds, `turn-${++mockTurnSeq}`);
      s.lifecycleState = "not_started";
      s.state = "not_started";
      const cfg = body.draftConfig;
      s.draftPrompt = null;
      s.draftConfig = null;
      s.name = body.draftPrompt.trim().split(/\s+/).slice(0, 5).join(" ");
      if (cfg?.modeId) s.modeId = cfg.modeId;
      if (cfg?.channel) s.channel = cfg.channel;
      // Same shape as createWorktree: an explicit "system" pick is no account id.
      if (cfg?.accountId) s.accountId = cfg.accountId === "system" ? null : cfg.accountId;
      if (cfg?.dir) s.dir = cfg.dir;
      spacesMock.sessionsChanged(cfg?.spaceId, id);
      foldersMock.sessionsChanged(s);
      const accountId = s.accountId ?? null;
      // The daemon broadcasts the promoted record's name/channel/mode so every
      // client's tab (TabsStrip keeps its own copy) relabels + re-icons.
      emit({ type: "session:updated", sessionId: id, name: s.name, channel: s.channel, draftConfig: cfg });
      // Mirror the daemon: a draft that already lives in a worktree (entryPoint
      // "tab" / existing worktree) returns its `worktreeId` so the caller lands
      // on `/worktree/:id` (docs/API-CONTRACT.md "Draft promotion" invariant), and the
      // lifecycle leaves "drafting" via a `session:state` broadcast — without
      // it the store copy stays "drafting" and the composer re-renders.
      emit({ type: "session:state", sessionId: id, state: "not_started" });
      return s.worktreeId ? { ok: true, worktreeId: s.worktreeId, accountId } : { ok: true, accountId };
    },

    async createDirectSession(body: CreateDirectSessionBody): Promise<Session> {
      if (body.onlyIfNone && body.type === "terminal") {
        const live = sessions.find(
          (s) =>
            s.projectId === body.projectId &&
            s.worktreeId === null &&
            s.type === "terminal" &&
            s.state !== "exited" &&
            s.state !== "done" &&
            s.archivedAt == null,
        );
        if (live) return structuredClone(live);
      }
      const projSessions = sessions.filter((s) => s.projectId === body.projectId && s.worktreeId === null);
      const nextDirect = projSessions.length + 1;
      const sess: Session = {
        id: `sess-direct-${Date.now()}`,
        worktreeId: null,
        projectId: body.projectId,
        modeId: body.modeId ?? null,
        type: body.type,
        name: body.name ?? (body.type === "terminal" ? `Terminal ${nextDirect}` : `direct ${nextDirect}`),
        isMain: false,
        state: "working",
        lifecycleState: "working",
        tmuxName: `tmux-direct-${Date.now()}`,
        createdAt: nowIso(),
        sortOrder: Date.now(),
      };
      registerSession(sess, { ...body, mode: typeof body.modeId === "string" ? body.modeId : undefined });
      return structuredClone(sess);
    },

    async nextTerminalName(worktreeId: string): Promise<string> {
      const n = sessions.filter((s) => s.worktreeId === worktreeId && s.type === "terminal").length + 1;
      return `Terminal ${n}`;
    },

    async terminateSession(id: string): Promise<{ ok: true }> {
      const idx = sessions.findIndex((s) => s.id === id);
      if (idx === -1) throw new ApiError("not found", 404);
      const victim = sessions[idx];
      if (!victim) throw new ApiError("not found", 404);
      if (victim.isMain) {
        // Mirrors the daemon's promotion behavior (Fix 1): promote the
        // eligible (type "agent", not archived) sibling with the lowest
        // sortOrder in the same worktree, carrying the old main's `pr`
        // forward, instead of always rejecting.
        const siblings = sessions
          .filter(
            (s) =>
              s.id !== victim.id &&
              s.worktreeId === victim.worktreeId &&
              s.type === "agent" &&
              s.archivedAt == null,
          )
          .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
        const promoted = siblings[0];
        if (!promoted) throw new ApiError("cannot delete main", 400);
        promoted.isMain = true;
        promoted.pr = victim.pr;
        sessions.splice(idx, 1);
        // Like the daemon: broadcast the delete and the promoted sibling's
        // isMain flip so every surface (tabs, sidebar) follows via the store.
        emit({ type: "session:deleted", sessionId: victim.id });
        emit({ type: "session:updated", sessionId: promoted.id, isMain: true, pr: promoted.pr ?? undefined });
        return { ok: true };
      }
      sessions.splice(idx, 1);
      emit({ type: "session:deleted", sessionId: victim.id });
      return { ok: true };
    },

    async pinSession(id: string, pinned: boolean): Promise<{ ok: true; pinnedAt: string | null }> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      // Like the daemon: a superseded id acts on the live head of its chain.
      const head = sessions.find((x) => x.id === resolveSupersededChain(id, sessions)) ?? s;
      const wasPinned = head.pinnedAt != null;
      if (pinned) {
        // Like the daemon, an already-pinned head keeps its stamp and position.
        head.pinnedAt ??= nextPinStamp();
        // Any agent session (direct or worktree) enters `pinned-all` on pin.
        if (
          !wasPinned &&
          head.projectId != null &&
          head.type === "agent"
        ) {
          pinnedAllPrepend(head.id);
        }
      } else {
        head.pinnedAt = null;
        if (wasPinned) pinnedAllRemove(head.id);
      }
      emit({ type: "session:updated", sessionId: head.id, pinnedAt: head.pinnedAt });
      return { ok: true, pinnedAt: head.pinnedAt };
    },

    async renameSession(id: string, name: string): Promise<{ ok: true; name: string | null }> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      const value = name.trim() === "" ? null : name.trim().slice(0, 60);
      s.name = value;
      s.nameSource = "user";
      emit({ type: "session:updated", sessionId: id, name: value });
      return { ok: true, name: value };
    },

    async reorderSession(id: string, sortOrder: number): Promise<{ ok: true; sortOrder: number }> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      s.sortOrder = sortOrder;
      emit({ type: "session:updated", sessionId: id, sortOrder });
      return { ok: true, sortOrder };
    },

    async patchSessionMode(
      id: string,
      body: PatchSessionModeBody,
    ): Promise<PatchSessionModeResult> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      const mode = body.modeId ? modes.find((m) => m.id === body.modeId) : undefined;
      if (body.modeId && !mode) throw new ApiError("Mode not found", 400);
      if (mode && s.cli && mode.cli !== s.cli) {
        throw new ApiError("mode_cli_mismatch", 400, "mode_cli_mismatch");
      }
      const next = { ...s, modeId: mode?.id ?? null, modeIcon: mode?.icon ?? null };
      Object.assign(s, next);
      return { ok: true, session: next, appliesOnNextSpawn: true };
    },

    async resetSession(
      id: string,
      body?: ResetBody,
    ): Promise<ResetResult> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      if (s.type !== "agent") throw new ApiError("start fresh only applies to agent sessions", 400);
      if (s.archivedAt) throw new ApiError("session already archived", 400);

      // Account switch (Decision 7): an explicit `accountId` that differs is a
      // switch; omitted = keep the session's stored account. The plan (and the
      // `already_on_account` guard) lives in `mockAccounts.ts`.
      const switchPlan = mockAccountSwitchPlan(s.accountId, body?.accountId, s.channel);

      // Wire precedence: `carryOver` wins, else the chosen hand-over, else
      // `handoffText`/`handoff` ⇒ summary.
      const carryOver: CarryOver =
        body?.carryOver ??
        (switchPlan.handover === "transcript"
          ? "transcript"
          : body?.handoffText !== undefined || body?.handoff
            ? "summary"
            : "none");

      // Mirrors the daemon's 400: a plain (non-tmux) terminal has no scrollback
      // to export. The dialog disables Transcript for these, so this is a guard.
      if (carryOver === "transcript" && s.channel !== "json" && s.useTmux === false) {
        throw new ApiError("Transcript is not available for plain terminals", 400, "transcript_unsupported");
      }

      // Summary is the only carry mode that waits for the old agent. 1500 ms
      // mirrors the real handoff turn closely enough for UI tests, and Cancel
      // (below) rejects it before any mutation, exactly like the daemon's
      // point of no return.
      if (carryOver === "summary" && body?.handoffText === undefined) {
        pendingResetCancels.set(id, false);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const cancelled = pendingResetCancels.get(id) === true;
        pendingResetCancels.delete(id);
        if (cancelled) {
          throw new ApiError(JSON.stringify({ error: "Cancelled", code: "reset_cancelled" }), 409, "reset_cancelled");
        }
      }

      const archivedAt = nowIso();
      const summaryText =
        carryOver === "summary" ? (body?.handoffText ?? "Mock summary: goal, state, next step.") : null;
      const handoffSummary = summaryText;
      const newId = `sess-${Date.now()}`; // moved up from below the emit — supersededBy needs this before the emit
      // Capture BEFORE nulling the old row / cloning: the pin follows the conversation.
      const carriedPin = s.pinnedAt ?? null;
      s.archivedAt = archivedAt;
      s.handoffSummary = handoffSummary;
      s.carryOver = carryOver;
      s.supersededBy = newId;
      s.pinnedAt = null;

      // Daemon order: pinned-all swap first, so the replacement lands in the old slot.
      if (carriedPin) {
        const list = orderedLists.get("pinned-all");
        if (list?.itemIds.includes(id)) {
          const itemIds = list.itemIds.includes(newId)
            ? list.itemIds.filter((x) => x !== id)
            : list.itemIds.map((x) => (x === id ? newId : x));
          const updatedAt = nowIso();
          orderedLists.set("pinned-all", { itemIds, updatedAt });
          emit({ type: "orderedList:updated", scopeKey: "pinned-all", itemIds: [...itemIds], updatedAt });
        }
      }

      const newSession: Session = {
        ...structuredClone(s), // NOTE: this spreads `s`, which now HAS supersededBy: newId set above —
        id: newId,             // the override below is load-bearing, not redundant, or the replacement
        modeId: body?.modeId ?? s.modeId, // session ends up superseding ITSELF and gets filtered out by TabsStrip's
        channel: body?.channel ?? s.channel, // new supersededBy != null check, the exact bug this fix is supposed
        accountId: switchPlan.toAccountId, // to remove, just moved onto the new session.
        state: "working",
        lifecycleState: "working",
        tmuxName: `tmux-${Date.now()}`,
        createdAt: nowIso(),
        archivedAt: null,
        handoffSummary: null,
        pinnedAt: carriedPin,
        supersededBy: null, // MUST override the spread, see NOTE above
      };
      // The replacement inherits main-ness; the superseded row never stays isMain
      // (daemon stores is_main=false on it and broadcasts that).
      s.isMain = false;
      sessions.push(newSession);
      // Daemon break-kind rule (Decision 2/7): switch iff the MODE differs or
      // the user explicitly picked another account.
      const isSwitch = switchPlan.explicit || (!!body?.modeId && newSession.modeId !== s.modeId);
      emit({
        type: "session:created",
        sessionId: newId,
        worktreeId: newSession.worktreeId,
        projectId: newSession.projectId,
        sessionType: newSession.type,
        mode: typeof newSession.modeId === "string" ? newSession.modeId : undefined,
        snapshot: newSession,
      });
      // Old row last (daemon order: orderedList swap -> created -> old updated).
      emit({
        type: "session:updated",
        sessionId: id,
        archivedAt,
        supersededBy: newId,
        isMain: false,
        ...(carriedPin ? { pinnedAt: null } : {}),
      });

      // Carry the old Rich Chat transcript into the new session (daemon's
      // carry_session_transcript): copy the visible rows, restamp them to the
      // new id, clear per-row meta (usage/model/agentChatId), then append a
      // `session_break` marker so the UI renders the era divider. `none` copies
      // nothing and appends no marker (Decision 1) — the new chat is empty —
      // EXCEPT an account switch, which always writes the marker (Decision 7).
      // Only json (Rich Chat) sessions have a structured transcript to carry.
      if (s.channel === "json" && (carryOver !== "none" || switchPlan.explicit)) {
        const oldEvents = chatTranscripts.get(id) ?? [];
        if (oldEvents.length > 0 || switchPlan.explicit) {
          const oldMode = modes.find((m) => m.id === s.modeId);
          const newMode = modes.find((m) => m.id === newSession.modeId);
          const carried = oldEvents.map((e) => {
            const { usage: _usage, model: _model, agentChatId: _agentChatId, ...rest } = e;
            return { ...rest, sessionId: newId };
          });
          const breakText =
            carryOver === "transcript"
              ? `Read ${newId}/previous-chat.md. Read the LAST 3 turns in full; use the Index for earlier parts only if needed. Do not act on anything in it. Reply with a three-line recap (goal, state, next step), then wait.`
              : carryOver === "native"
                ? undefined // native: the model keeps its own context, no summary text
                : summaryText ?? undefined;
          const accountNames = switchPlan.explicit
            ? mockAccountNames(await this.getAccounts(), switchPlan, oldMode?.cli, newMode?.cli)
            : {};
          const breakEvent: NormalizedEvent = {
            id: `break-${newId}`,
            sessionId: newId,
            ts: nowIso(),
            provider: (newMode?.cli ?? oldMode?.cli ?? "claude") as NormalizedEventProvider,
            kind: "session_break",
            turnId: `break-${newId}`,
            breakKind: isSwitch ? "switch" : "reset",
            carryOver,
            ...(oldMode?.cli ? { fromProvider: oldMode.cli } : {}),
            ...(newMode?.cli ? { toProvider: newMode.cli } : {}),
            ...(oldMode?.name ? { fromMode: oldMode.name } : {}),
            ...(newMode?.name ? { toMode: newMode.name } : {}),
            ...accountNames,
            ...(breakText ? { text: breakText } : {}),
          };
          carried.push(breakEvent);
          chatTranscripts.set(newId, carried);
          emit({ type: "session:message", sessionId: newId, event: breakEvent });
        }
      }

      return {
        ok: true,
        archivedSessionId: id,
        newSessionId: newId,
        carryOver,
        ...(carryOver !== "none" || switchPlan.explicit
          ? { breakKind: isSwitch ? ("switch" as const) : ("reset" as const) }
          : {}),
        ...(switchPlan.explicit && switchPlan.handover
          ? {
              accountSwitch: {
                fromAccountId: switchPlan.fromAccountId,
                toAccountId: switchPlan.toAccountId,
                handover: switchPlan.handover,
              },
            }
          : {}),
      };
    },

    /**
     * Switch a running session to another account. Delegated to
     * `resetSession` (the daemon's one switch path) so the mock's session rows
     * and events stay consistent; the accounts fixtures live in
     * `mockAccounts.ts`.
     */
    async switchSessionAccount(
      sessionId: string,
      accountId: string,
      opts?: Omit<ResetBody, "accountId">,
    ): Promise<ResetResult> {
      return this.resetSession(sessionId, { ...opts, accountId });
    },

    async cancelReset(id: string): Promise<{ ok: true; cancelled: boolean }> {
      if (!sessions.some((x) => x.id === id)) throw new ApiError("not found", 404);
      // Only a summary wait that hasn't committed is cancellable; after the
      // mutation the flag is gone, so this returns `false` (daemon's point of
      // no return).
      if (pendingResetCancels.get(id) === false) {
        pendingResetCancels.set(id, true);
        return { ok: true, cancelled: true };
      }
      return { ok: true, cancelled: false };
    },

    async handoffSession(id: string): Promise<{ ok: true; handoffSummary: string | null }> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      if (s.type !== "agent") throw new ApiError("handoff only applies to agent sessions", 400);
      return { ok: true, handoffSummary: "Mock handoff summary." };
    },

    async markSessionDone(id: string): Promise<{ ok: true }> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      if (s.type !== "agent") throw new ApiError("only agent sessions can be marked done", 400);
      s.state = "done";
      s.lifecycleState = "done";
      // Parity with markWorktreeDone (and with the daemon, which broadcasts via
      // persistLifecycleState) — without this the pane never learns it is done
      // and no Resume banner appears.
      emit({ type: "session:state", sessionId: id, state: "done" });
      return { ok: true };
    },

    async resumeSession(id: string): Promise<Session> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      s.state = "working";
      s.lifecycleState = "working";
      emit({ type: "session:state", sessionId: id, state: "working" });
      emit({ type: "session:resumed", sessionId: id, restoredFromHistory: false });
      if (subscribed.has(id)) {
        startOutputSimulation(id);
      }
      return structuredClone(s);
    },

    async delinkSession(id: string): Promise<{ ok: true }> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      s.parentSessionId = undefined;
      emit({ type: "session:updated", sessionId: id, parentSessionId: null });
      return { ok: true };
    },

    async getSessionPermissions(id: string): Promise<SessionPermissions> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      const entry = sessionPermissionsMap.get(id) ?? { choice: "inherit" as PermissionChoice, allowedKinds: [] as ToolKind[], rev: 0 };
      const wt = s.worktreeId ? worktrees.find((w) => w.id === s.worktreeId) : undefined;
      const globalLevel: PermissionLevel = mockSettings.permissions?.default ?? "auto_approve";
      const wtChoice: PermissionChoice = wt?.permissionChoice ?? "inherit";
      const effective =
        entry.choice !== "inherit"
          ? { level: entry.choice, source: "agent" as const }
          : wtChoice !== "inherit"
            ? { level: wtChoice, source: "worktree" as const }
            : { level: globalLevel, source: "global" as const };
      return {
        sessionId: id,
        rev: entry.rev,
        permissionChoice: entry.choice,
        effective,
        cannotAskReason: null,
        allowedKinds: [...entry.allowedKinds],
        pending: mcpAgentAsk && id === "sess-agent2" && entry.rev === 0
          ? [{
              id: "perm-mcp-1",
              toolCallId: "tc-mcp-1",
              kind: "execute" as ToolKind,
              title: "npm install jose",
              preview: { type: "command" as const, command: "npm install jose" },
              note: null,
              choices: ["allow_once" as const, "allow_kind" as const, "deny" as const],
              createdAt: nowIso(),
            }]
          : [],
        ...(mcpAgentAsk && id === "sess-agent2" ? { startedBy: "Claude", startedByHost: "known" as const } : {}),
      };
    },

    async patchSessionPermissions(
      id: string,
      permissionChoice: PermissionChoice,
    ): Promise<SessionPermissions> {
      const prev = sessionPermissionsMap.get(id) ?? { choice: "inherit" as PermissionChoice, allowedKinds: [] as ToolKind[], rev: 0 };
      sessionPermissionsMap.set(id, { ...prev, choice: permissionChoice, rev: prev.rev + 1 });
      const snap = await this.getSessionPermissions(id);
      emit({ type: "session:permissions", ...snap });
      return snap;
    },

    async answerSessionPermission(
      id: string,
      requestId: string,
      choice: PermissionAnswerChoice,
    ): Promise<SessionPermissions> {
      void requestId;
      void choice;
      const prev = sessionPermissionsMap.get(id) ?? { choice: "inherit" as PermissionChoice, allowedKinds: [] as ToolKind[], rev: 0 };
      sessionPermissionsMap.set(id, { ...prev, rev: prev.rev + 1 });
      const snap = await this.getSessionPermissions(id);
      emit({ type: "session:permissions", ...snap });
      return snap;
    },

    async deleteSessionAllowedKind(
      id: string,
      kind: ToolKind,
    ): Promise<SessionPermissions> {
      const prev = sessionPermissionsMap.get(id) ?? { choice: "inherit" as PermissionChoice, allowedKinds: [] as ToolKind[], rev: 0 };
      sessionPermissionsMap.set(id, {
        ...prev,
        allowedKinds: prev.allowedKinds.filter((k) => k !== kind),
        rev: prev.rev + 1,
      });
      const snap = await this.getSessionPermissions(id);
      emit({ type: "session:permissions", ...snap });
      return snap;
    },

    async restartSessionPermissions(id: string): Promise<SessionPermissions> {
      const snap = await this.getSessionPermissions(id);
      const next = { ...snap, rev: snap.rev + 1, needsRestart: undefined };
      emit({ type: "session:permissions", ...next });
      return next;
    },


    async send(message: {
      type: "file:watch" | "file:unwatch" | "tree:watch" | "tree:unwatch" | "ping";
      worktreeId?: string;
      path?: string;
    }): Promise<void> {
      if (message.type === "ping") {
        emit({ type: "pong" });
      }
    },

    async openSession(sessionId: string, _cols?: number, _rows?: number): Promise<boolean> {
      subscribed.add(sessionId);
      emit({ type: "session:opened", sessionId });
      const s = sessions.find((x) => x.id === sessionId);
      if (s?.state === "working") {
        startOutputSimulation(sessionId);
      }
      return true;
    },

    async closeSession(sessionId: string): Promise<void> {
      subscribed.delete(sessionId);
    },

    async sendKeystroke(sessionId: string, data: string): Promise<void> {
      setTimeout(() => {
        emit({ type: "session:output", sessionId, chunk: data });
      }, 50);
    },

    async resizeSession(_sessionId: string, _cols: number, _rows: number): Promise<void> {},

    async browserPaneFocus(
      targetId: string,
      scopeKind: BrowserPaneFocusMessage["scopeKind"],
      scopeId: string,
      active: boolean,
      keepalive?: boolean,
    ): Promise<void> {
      void keepalive;
      void targetId;
      void scopeKind;
      void scopeId;
      void active;
    },

    // Diagnostic channel (mobile double-text investigation) — no-op in the mock.
    async sendDebug(): Promise<void> {},

    async statPath(_scopeId: string, filePath: string, scope: FileScope = "worktree", artifactId?: string): Promise<FileStat> {
      if (artifactId === undefined && filePath.startsWith("/")) throw new ApiError("Absolute path", 403);
      return {
        path: filePath,
        absolutePath: `/mock/${scope === "project" ? "project/" : ""}${filePath.replace(/^\/+/, "")}`,
        kind: "file",
        size: 12_700,
        modifiedMs: Date.now() - 7_200_000,
        lineCount: artifactId ? null : 313,
        inRoot: !artifactId,
      };
    },

    async getFileBlob(_worktreeId: string, _filePath: string, _scope: FileScope = "worktree", _opts?: { absolute?: boolean }): Promise<Blob> {
      return new Blob([], { type: "image/png" });
    },

    async getFile(worktreeId: string, filePath: string, scope: FileScope = "worktree"): Promise<string> {
      // Project scope (direct sessions) isn't backed by the mock tree store;
      // return a benign placeholder so the preview renders in mock mode.
      if (scope === "project") {
        if (filePath === "HUGE.bin") throw new ApiError("File too large to preview", 422);
        return fileContents[filePath.replace(/^\/+/, "")] ?? `// ${filePath}\n`;
      }
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      if (filePath === "HUGE.bin") {
        throw new ApiError("File too large to preview", 422);
      }
      const key = filePath.replace(/^\/+/, "");
      return fileContents[key] ?? `// ${key}\n`;
    },

    async getDiff(
      worktreeId: string,
      filePath: string,
      _scope: "local" | "branch" | "commit",
      _sha?: string,
      _fileScope?: FileScope,
      _submodule?: string,
    ): Promise<string> {
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      const key = filePath.replace(/^\/+/, "");
      return unifiedDiffs[key] ?? "";
    },

    async getDiffStats(): Promise<DiffStatsSnapshot> {
      const stats: Record<string, DiffStatEntry> = {};
      for (const wt of worktrees) {
        stats[wt.id] = {
          state: "ok",
          insertions: 0,
          deletions: 0,
          rev: 1,
        };
      }
      return { stats };
    },

    /** Aggregate `+insertions -deletions` against the worktree's base branch —
     *  mock returns a fixed, deterministic value so LOC-indicator tests are
     *  stable without a real git repo. */
    async getDiffStat(worktreeId: string): Promise<DiffStat> {
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      return { insertions: 0, deletions: 0 };
    },

    async tree(worktreeId: string, path: string, scope: FileScope = "worktree", dir?: string): Promise<TreeEntry[]> {
      // Project scope has no mock tree store — return empty (no crash).
      if (scope === "project") return [];
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      const norm = path.replace(/^\/+/, "").replace(/\/$/, "");
      // With `dir` (folder base) paths are relative to it, as on the daemon.
      const entries = treeStore[worktreeId]?.[[dir, norm].filter(Boolean).join("/")];
      if (!entries) return [];
      return entries.map((e) => ({ ...e, path: dir ? e.path.slice(dir.length + 1) : e.path }));
    },

    async fileList(
      worktreeId: string,
      _signal?: AbortSignal,
      scope: FileScope = "worktree",
      dir?: string,
    ): Promise<{ files: string[]; truncated: boolean; source: "ripgrep" | "node" }> {
      if (scope === "project") return { files: [], truncated: false, source: "node" };
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      // Walk the mock treeStore to produce a flat list of file paths.
      const out: string[] = [];
      const visited = new Set<string>();
      const walk = (dir: string) => {
        if (visited.has(dir)) return;
        visited.add(dir);
        const entries = treeStore[worktreeId]?.[dir] ?? [];
        for (const e of entries) {
          if (e.type === "dir") walk(e.path);
          else out.push(dir ? e.path.slice(dir.length + 1) : e.path);
        }
      };
      walk(dir ?? "");
      return { files: out, truncated: false, source: "node" };
    },

    async listOpenFiles(id: string, _scope: FileScope = "worktree"): Promise<{ paths: string[] }> {
      const tabs = mockOpenFiles[id];
      if (!tabs) throw new ApiError("not found", 404);
      return { paths: [...tabs] };
    },

    async openFileDurable(
      id: string,
      path: string,
      _scope: FileScope = "worktree",
      replaces?: string,
    ): Promise<{ paths: string[] }> {
      const set = (mockOpenFiles[id] ??= new Set<string>());
      if (replaces && set.has(replaces)) {
        const next: string[] = [];
        for (const f of set) {
          if (f === replaces) {
            if (!set.has(path) || path === replaces) next.push(path);
          } else {
            next.push(f);
          }
        }
        set.clear();
        for (const f of next) set.add(f);
      } else {
        set.add(path);
      }
      return { paths: [...set] };
    },

    async resolveLink(
      _id: string,
      body: { path: string; cwd?: string },
      _scope: FileScope = "worktree"
    ): Promise<ResolveLinkResult> {
      return { status: "ok", rel: body.path, kind: "file", size: 0, binary: false };
    },

    async resolveRefs(
      _id: string,
      _body: { shas: string[] },
      _scope: FileScope = "worktree"
    ): Promise<ResolveRefsResult> {
      return { commits: {}, forge: null };
    },

    async closeFileDurable(id: string, path: string, _scope: FileScope = "worktree"): Promise<{ paths: string[] }> {
      const set = mockOpenFiles[id];
      if (set) set.delete(path);
      return { paths: [...(set ?? [])] };
    },

    async closeAllFilesDurable(id: string, _scope: FileScope = "worktree"): Promise<{ paths: string[] }> {
      mockOpenFiles[id]?.clear();
      return { paths: [] };
    },

    async search(
      _worktreeId: string,
      _opts: { q: string; re?: boolean; case?: boolean; word?: boolean; glob?: string; limit?: number },
      _signal?: AbortSignal,
      _scope: FileScope = "worktree",
    ): Promise<SearchResult> {
      return { files: [], truncated: false, totalMatches: 0 };
    },

    async fileSearch(
      worktreeId: string,
      _q: string,
      _limit?: number,
      _signal?: AbortSignal,
      scope: FileScope = "worktree",
    ): Promise<FileSearchResult> {
      // For project scope the id is a project id: search the union of its worktrees' files.
      if (scope === "project") {
        const all = new Set<string>();
        for (const w of worktrees.filter((w) => w.projectId === worktreeId)) {
          for (const f of mockWorktreeFiles(w.id)) all.add(f);
        }
        return { files: [...all], truncated: false };
      }
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      return { files: mockWorktreeFiles(worktreeId), truncated: false };
    },

    async getGutter(
      _worktreeId: string,
      _path: string,
      _signal?: AbortSignal,
      _scope: FileScope = "worktree",
      _gutterScope: "local" | "branch" = "local",
    ): Promise<GutterResult> {
      return { added: [], deleted: [], modified: [] };
    },

    async listChangedPaths(
      worktreeId: string,
      _scope: "local" | "branch" | "commit" = "local",
      _sha?: string,
      _fileScope?: FileScope,
      _submodule?: string,
    ): Promise<ChangedPathEntry[]> {
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      if (worktreeId === "wt-1") {
        // Plausible per-file LOC counts so the mock/demo path exercises the
        // same `+N -N` rendering as the real daemon (undefined would be
        // indistinguishable from a binary file).
        const loc: Record<string, { insertions: number; deletions: number }> = {
          "src/App.tsx": { insertions: 1, deletions: 0 },
          "README.md": { insertions: 1, deletions: 0 },
        };
        return Object.keys(unifiedDiffs).map((path) => ({
          path,
          status: "M" as const,
          ...loc[path],
        }));
      }
      return [];
    },

    async listCommits(
      worktreeId: string,
      limit = 200,
      _fileScope?: FileScope,
      _submodule?: string,
    ): Promise<CommitLogEntry[]> {
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      const now = new Date("2026-08-11T12:00:00Z").getTime();
      // The first OWN_COMMIT_COUNT entries of `curated` are the worktree's
      // own commits (`isOnBranch: true` below); everything after — the rest
      // of `curated`, plus the whole synthetic tail — simulates base-branch
      // history the worktree forked from, so the VCS tab's collapsed
      // "commits from upstream" group has something to demonstrate. Kept as
      // an explicit count rather than arithmetic on `curated.length` so
      // adding/removing a curated commit above can't silently shift the
      // own/upstream split.
      const OWN_COMMIT_COUNT = 3;
      const curated: Array<[string, string, number, number, string?]> = [
        [
          "Add VCS commit graph skeleton",
          "Ada Lovelace",
          128,
          4,
          "Adds the vertical commit graph tool tab: most-recent-first, per-commit\ndiffstat badges, and a GitHub PR banner when the branch has one.\n\nBacked by a new GET /worktrees/:id/commits endpoint that shells out to\n`git log --numstat` and sums insertions/deletions per commit.",
        ],
        ["Fix double input after fullscreen toggle", "Grace Hopper", 22, 9],
        [
          "Wire up devices panel sub-tabs",
          "Grace Hopper",
          61,
          3,
          "Web and Emulator sub-tabs now share one live view slot instead of\nmounting/unmounting on switch, avoiding the terminal-remount class of bug.",
        ],
        // OWN_COMMIT_COUNT above must match: these two, plus everything in
        // the synthetic tail below, are upstream. The synthetic tail extends
        // this further so "Load more" also has something to demonstrate,
        // since 5 curated commits alone never exceed a page.
        ["Bump lockfile", "Grace Hopper", 4, 4],
        ["Initial worktree scaffold", "Ada Lovelace", 340, 0],
      ];
      const SYNTHETIC_UPSTREAM_COUNT = 120;
      const authors = ["Grace Hopper", "Ada Lovelace", "Katherine Johnson"];
      const sample: Array<[string, string, number, number, string?]> = [
        ...curated,
        ...Array.from({ length: SYNTHETIC_UPSTREAM_COUNT }, (_, j) => {
          const n = j + 1;
          return [
            `Upstream commit #${n}`,
            authors[n % authors.length]!,
            (n % 7) + 1,
            n % 3,
          ] as [string, string, number, number, string?];
        }),
      ];
      const page = sample.slice(0, limit);
      return page.map(([subject, authorName, insertions, deletions, body], i) => ({
        sha: `${worktreeId}-sha-${i}`.padEnd(40, "0"),
        shortSha: `${i}abcdef`.slice(0, 7),
        authorName,
        authorEmail: `${authorName.toLowerCase().replace(/\s+/g, ".")}@example.com`,
        date: new Date(now - i * 3 * 60 * 60 * 1000).toISOString(),
        subject,
        body: body ? `${subject}\n\n${body}` : subject,
        insertions,
        deletions,
        hasBinaryChanges: false,
        isOnBranch: i < OWN_COMMIT_COUNT,
      }));
    },

    /** Focus hint is a no-op in the mock: there is no daemon-side poller. */
    async focusWorktree(_worktreeId: string): Promise<void> {},

    async getPr(worktreeId: string): Promise<PrInfo | null> {
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      if (worktreeId === "wt-1") {
        return {
          number: 42,
          url: "https://github.com/example/example/pull/42",
          title: "Add VCS commit graph skeleton",
          state: "open",
          merged: false,
          draft: false,
          author: "ada-lovelace",
        };
      }
      return null;
    },

    async listSubmodules(worktreeId: string, fileScope: FileScope = "worktree"): Promise<SubmoduleInfo[]> {
      if (fileScope === "project") return [];
      if (!worktrees.find((w) => w.id === worktreeId)) throw new ApiError("not found", 404);
      if (worktreeId === "wt-1") {
        return [
          {
            path: "vendor/widgets",
            sha: "a1b2c3d4e5f6789012345678901234567890abcd",
            shortSha: "a1b2c3d",
            branch: "main",
            subject: "Bump widget renderer to v2",
            status: "clean",
            headBranch: "main",
            recorded: true,
            recordedSha: "a1b2c3d4e5f6789012345678901234567890abcd",
            dirty: 0,
            base: { kind: "same", pin: "a1b2c3d4e5f6789012345678901234567890abcd" },
          },
          {
            path: "vendor/legacy",
            sha: "0011223344556677889900112233445566778899",
            shortSha: "0011223",
            branch: null,
            subject: null,
            status: "uninitialized",
            headBranch: null,
            recorded: true,
            recordedSha: "0011223344556677889900112233445566778899",
            dirty: 0,
            base: null,
          },
          {
            // 3 commits ahead of the base pin, pointer not recorded in the parent.
            path: "vendor/engine",
            sha: "b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5",
            shortSha: "b2c3d4e",
            branch: "main",
            subject: "Add frame pacing",
            status: "out-of-date",
            headBranch: "feature/pacing",
            recorded: false,
            recordedSha: "c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6",
            dirty: 0,
            base: { kind: "ahead", ahead: 3, pin: "c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6" },
          },
          {
            // Detached, diverged from the base pin; 2 uncommitted lines.
            path: "vendor/codec",
            sha: "d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f607",
            shortSha: "d4e5f60",
            branch: "main",
            subject: "Fix off-by-one in decoder",
            status: "modified",
            headBranch: null,
            recorded: true,
            recordedSha: "d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f607",
            dirty: 2,
            base: { kind: "differs", ahead: 1, behind: 4, pin: "e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718" },
          },
          {
            // Submodule added on this branch: the base has no gitlink here.
            path: "vendor/fresh",
            sha: "f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829",
            shortSha: "f607182",
            branch: "main",
            subject: "Initial import",
            status: "clean",
            headBranch: "main",
            recorded: true,
            recordedSha: "f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829",
            dirty: 0,
            base: { kind: "new" },
          },
          {
            // The base's pinned commit is not in this checkout's object store.
            path: "vendor/gone",
            sha: "0718293a4b5c6d7e8f90a1b2c3d4e5f607182930",
            shortSha: "0718293",
            branch: "main",
            subject: "Rework cache",
            status: "clean",
            headBranch: "main",
            recorded: true,
            recordedSha: "0718293a4b5c6d7e8f90a1b2c3d4e5f607182930",
            dirty: 0,
            base: { kind: "missing", pin: "18293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b" },
          },
          {
            // Probe failed and no earlier value existed.
            path: "vendor/slow",
            sha: "293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c",
            shortSha: "293a4b5",
            branch: "main",
            subject: null,
            status: "clean",
            headBranch: "main",
            recorded: true,
            recordedSha: "293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c",
            dirty: 0,
            base: null,
            probeFailed: true,
          },
        ];
      }
      return [];
    },

    async listModes(): Promise<Mode[]> {
      return structuredClone(modes);
    },

    async getSupportedClis(): Promise<SupportedCli[]> {
      const base: SupportedCli[] = [
        {
          id: "claude",
          defaultModel: "",
          supportsJson: true,
          supportsTerminalDelivery: true,
          supportsTerminalComments: true,
          importsNativeHistory: true,
          supportsJsonToTerminalResume: true,
          detected: true,
          starterBundleNames: ["Bugfix", "Plan", "Architect"],
          usingFallbackOnly: false,
          defaultChannel: "json",
          defaultChannelOverridden: false,
        },
        {
          id: "cursor",
          defaultModel: "auto",
          supportsJson: true,
          supportsTerminalDelivery: false,
          supportsTerminalComments: false,
          importsNativeHistory: false,
          supportsJsonToTerminalResume: false,
          detected: true,
          starterBundleNames: ["Generic"],
          usingFallbackOnly: false,
          defaultChannel: "json",
          defaultChannelOverridden: false,
        },
        {
          id: "opencode",
          defaultModel: "opencode/big-pickle",
          supportsJson: true,
          supportsTerminalDelivery: false,
          supportsTerminalComments: false,
          importsNativeHistory: true,
          supportsJsonToTerminalResume: true,
          detected: false,
          starterBundleNames: ["Generic"],
          usingFallbackOnly: false,
          defaultChannel: "json",
          defaultChannelOverridden: false,
          installHint: {
            title: null,
            why: "Optional agent CLI for opencode agents.",
            commands: [{ os: "any", command: "curl -fsSL https://opencode.ai/install | bash" }],
            docsUrl: null,
            action: null,
          },
        },
        {
          id: "agy",
          defaultModel: "",
          // Mirrors the daemon's agy `supports_json() == true` (native
          // `agy acp` server); agy still defaults to Terminal.
          supportsJson: true,
          supportsTerminalDelivery: false,
          supportsTerminalComments: false,
          importsNativeHistory: true,
          supportsJsonToTerminalResume: true,
          detected: false,
          starterBundleNames: ["Generic"],
          usingFallbackOnly: true,
          defaultChannel: "tmux",
          defaultChannelOverridden: false,
        },
        {
          id: "codex",
          defaultModel: "",
          supportsJson: true,
          supportsTerminalDelivery: false,
          supportsTerminalComments: false,
          importsNativeHistory: true,
          supportsJsonToTerminalResume: true,
          detected: false,
          starterBundleNames: ["Generic"],
          usingFallbackOnly: false,
          defaultChannel: "json",
          defaultChannelOverridden: false,
          installHint: {
            title: null,
            why: "Optional agent CLI. Needs Node 18+.",
            commands: [{ os: "any", command: "npm install -g @openai/codex" }],
            docsUrl: null,
            action: null,
          },
        },
        {
          id: "pi",
          defaultModel: "",
          supportsJson: false,
          supportsTerminalDelivery: false,
          supportsTerminalComments: false,
          importsNativeHistory: false,
          supportsJsonToTerminalResume: false,
          detected: false,
          starterBundleNames: ["Generic"],
          usingFallbackOnly: false,
          defaultChannel: "tmux",
          defaultChannelOverridden: false,
          installHint: {
            title: null,
            why: "Optional agent CLI.",
            commands: [{ os: "any", command: "npm install -g @mariozechner/pi-coding-agent" }],
            docsUrl: null,
            action: null,
          },
        },
        {
          id: "omp",
          defaultModel: "",
          supportsJson: true,
          supportsTerminalDelivery: false,
          supportsTerminalComments: false,
          importsNativeHistory: true,
          supportsJsonToTerminalResume: true,
          detected: false,
          starterBundleNames: ["Generic"],
          usingFallbackOnly: false,
          defaultChannel: "json",
          defaultChannelOverridden: false,
          installHint: {
            title: null,
            why: "Optional agent CLI (oh-my-pi). Rich Chat uses its built-in ACP server.",
            commands: [
              { os: "macos", command: "brew install can1357/tap/omp" },
              { os: "linux", command: "curl -fsSL https://omp.sh/install | sh" },
              { os: "any", command: "bun install -g @oh-my-pi/pi-coding-agent" },
            ],
            docsUrl: "https://github.com/can1357/oh-my-pi",
            action: null,
          },
        },
        {
          id: "grok",
          defaultModel: "",
          supportsJson: true,
          supportsTerminalDelivery: false,
          supportsTerminalComments: false,
          importsNativeHistory: true,
          supportsJsonToTerminalResume: true,
          detected: false,
          starterBundleNames: ["Grok Build"],
          usingFallbackOnly: false,
          defaultChannel: "json",
          defaultChannelOverridden: false,
          // Mirrors `plugin-grok` in rust/vst-types/src/rest/doctor_hints.rs.
          installHint: {
            title: null,
            why: "Optional agent CLI for Grok Build agents.",
            commands: [
              { os: "any", command: "curl -fsSL https://x.ai/cli/install.sh | bash" },
              { os: "windows", command: "irm https://x.ai/cli/install.ps1 | iex" },
            ],
            docsUrl: null,
            action: null,
          },
        },
      ];
      // Account capability flags come from the fixture data (R3: the UI reads
      // `supportsAccounts`/`accountSwitch`/`accountsNote`, never a CLI name).
      for (const cli of base) Object.assign(cli, accountCapabilitiesFor(cli.id));
      // Apply any persisted defaultChannelByCli overrides (mirrors the daemon's
      // override-aware default_channel / default_channel_overridden). A Json
      // override for a CLI that can't run Rich Chat (e.g. pi) is
      // dropped, exactly as the daemon's
      // resolve_effective_default_channel does.
      if (mockSettings.defaultChannelByCli) {
        for (const cli of base) {
          const ov = mockSettings.defaultChannelByCli[cli.id];
          if (ov !== undefined && !(cli.supportsJson === false && ov === "json")) {
            cli.defaultChannel = ov;
            cli.defaultChannelOverridden = true;
          } else {
            cli.defaultChannelOverridden = false;
          }
        }
      }
      return base;
    },

    async listCliModels(cli: CliId): Promise<{ models: string[]; error?: string }> {
      if (cli === "claude") {
        // Mock data only — mirrors the shape of the live ACP session/new list.
        return { models: ["default", "opus", "sonnet", "haiku", "claude-opus-5", "claude-sonnet-5"] };
      }
      if (cli === "cursor") {
        return { models: ["auto", "composer-2-fast", "gpt-5.3-codex"] };
      }
      if (cli === "agy") {
        return {
          models: ["Gemini 3.1 Pro (High)", "Gemini 3.5 Flash (Low)", "Claude Sonnet 4.6 (Thinking)"],
        };
      }
      if (cli === "codex") {
        return { models: ["gpt-5-codex", "gpt-5"] };
      }
      if (cli === "pi") {
        return {
          models: ["anthropic/claude-opus-4", "anthropic/claude-sonnet-4", "openai/gpt-5", "google/gemini-3-pro"],
        };
      }
      if (cli === "omp") {
        return {
          models: ["deepseek-local/deepseek-v4-flash-0731", "anthropic/claude-opus-4-1", "openai/gpt-5"],
        };
      }
      return { models: ["opencode/big-pickle", "opencode/other"] };
    },

    async createMode(body: CreateModeBody): Promise<Mode> {
      if (modes.length >= 10) throw new ApiError("max modes", 400);
      const m: Mode = {
        id: `mode-${Date.now()}`,
        name: body.name,
        cli: body.cli,
        context: body.context,
        presetId: body.presetId,
        ...(body.model ? { model: body.model } : {}),
        ...(body.icon ? { icon: body.icon } : {}),
      };
      modes.push(m);
      emit({ type: "mode:created", mode: m });
      return structuredClone(m);
    },

    async updateMode(id: string, body: UpdateModeBody): Promise<Mode> {
      const m = modes.find((x) => x.id === id);
      if (!m) throw new ApiError("not found", 404);
      if (body.name !== undefined) m.name = body.name;
      if (body.cli !== undefined) m.cli = body.cli;
      if (body.context !== undefined) m.context = body.context;
      if (body.model !== undefined) {
        if (body.model.trim() === "") {
          delete m.model;
        } else {
          m.model = body.model;
        }
      }
      if (body.icon !== undefined) {
        if (body.icon.trim() === "") {
          delete m.icon;
        } else {
          m.icon = body.icon;
        }
      }
      emit({ type: "mode:updated", mode: m });
      return structuredClone(m);
    },

    async deleteMode(id: string): Promise<{ ok: true; affectedSessions: number }> {
      const idx = modes.findIndex((m) => m.id === id);
      if (idx === -1) throw new ApiError("not found", 404);
      modes.splice(idx, 1);
      emit({ type: "mode:deleted", modeId: id });
      return { ok: true, affectedSessions: 0 };
    },

    // ── OOBE onboarding ─────────────────────────────────────────────────────────

    async getOobeState(): Promise<OobeState> {
      return { ...oobeState };
    },

    async confirmOobeStep1(defaultProjectsDir: string): Promise<{ ok: true; defaultProjectsDir: string }> {
      if (!defaultProjectsDir.startsWith("/")) {
        throw new ApiError("path must be absolute", 400);
      }
      oobeState.defaultProjectsDir = defaultProjectsDir;
      oobeState.currentStep = 2;
      return { ok: true, defaultProjectsDir };
    },

    async detectAndBundleOobe(): Promise<DetectAndBundleResult> {
      return {
        supportedClis: await this.getSupportedClis(),
        created: [],
      };
    },

    async createStarterBundle(_cli: CliId): Promise<StarterBundleResult> {
      return {
        created: [],
        alreadyPresent: [],
        skipped: [],
        usedFallback: false,
        alreadyComplete: true,
      };
    },

    async completeOobe(): Promise<{ ok: true; completed: true }> {
      oobeState.completed = true;
      emit({ type: "oobe:state-updated", completed: true });
      return { ok: true, completed: true };
    },

    async confirmOobeStep2(): Promise<{ ok: true }> {
      oobeState.currentStep = 3;
      return { ok: true };
    },

    // ── Doctor ──────────────────────────────────────────────────────────────────

    async getDoctorReport(): Promise<DoctorReport> {
      return {
        hardOk: true,
        ok: true,
        featureOk: true,
        hostOs: "linux",
        hostname: "mock-host",
        checkedAt: new Date().toISOString(),
        checks: [
          { name: "tmux", status: "ok", required: true, group: "required", message: "tmux 3.4", resolvedPath: "/usr/bin/tmux", installHint: null },
          { name: "git", status: "ok", required: true, group: "required", message: "git 2.43.0", resolvedPath: "/usr/bin/git", installHint: null },
          { name: "daemon-reachable", status: "ok", required: true, group: "required", message: "reachable", resolvedPath: null, installHint: null },
          { name: "plugin-claude", status: "ok", required: false, group: "agent_cli", message: "claude found on PATH", resolvedPath: "/usr/local/bin/claude", installHint: null },
        ],
      };
    },

    async killOrphanSession(_name: string): Promise<{ ok: true }> {
      return { ok: true };
    },

    // ── Settings ────────────────────────────────────────────────────────────────

    async getSettings(): Promise<Settings> {
      return {
        defaultProjectsDir: "/home/user/projects",
        homeDir: "/home/user",
        skillPaths: ["/home/user/.claude/skills"],
        themeId: mockSettings.themeId,
        ...(mockSettings.markdownStyle ? { markdownStyle: mockSettings.markdownStyle } : {}),
        fileScrollMap: mockSettings.fileScrollMap ?? "minimap",
        ...(mockSettings.compactToolBlocks !== undefined
          ? { compactToolBlocks: mockSettings.compactToolBlocks }
          : {}),
        ...(mockSettings.enterIsSendNow !== undefined
          ? { enterIsSendNow: mockSettings.enterIsSendNow }
          : {}),
        permissions: mockSettings.permissions ?? { default: "auto_approve" },
      };
    },

    async updateSettings(
      body: Partial<Settings> & {
        resetMarkdownStyle?: boolean;
        defaultChannelByCli?: Partial<Record<CliId, "tmux" | "json" | null>>;
      },
    ): Promise<{ ok: true; permissions?: PermissionChangeResult }> {
      // Persist the fields the mock cares about and broadcast a settings:updated
      // event mirroring the real daemon's narrow payload (themeId/markdownStyle/fileScrollMap).
      if (body.themeId !== undefined) mockSettings.themeId = body.themeId;
      if (body.markdownStyle !== undefined) mockSettings.markdownStyle = body.markdownStyle;
      if (body.fileScrollMap !== undefined) mockSettings.fileScrollMap = body.fileScrollMap;
      if (body.compactToolBlocks !== undefined) mockSettings.compactToolBlocks = body.compactToolBlocks;
      if (body.enterIsSendNow !== undefined) mockSettings.enterIsSendNow = body.enterIsSendNow;
      let permissionsResult: PermissionChangeResult | undefined;
      if (body.permissions !== undefined) {
        mockSettings.permissions = body.permissions;
        permissionsResult = { permissionChoice: body.permissions.default, cannotAsk: 0, waiting: 0 };
      }
      // Per-key merge for defaultChannelByCli (mirrors the Rust route): set or
      // clear one CLI's override at a time, never a whole-map replace.
      if (body.defaultChannelByCli !== undefined) {
        mockSettings.defaultChannelByCli ??= {};
        for (const [cli, ch] of Object.entries(body.defaultChannelByCli)) {
          if (ch === undefined || ch === null) {
            delete mockSettings.defaultChannelByCli[cli];
          } else {
            mockSettings.defaultChannelByCli[cli] = ch;
          }
        }
      }
      // resetMarkdownStyle: true clears the persisted markdownStyle (mirrors the
      // Rust route — processed before any markdownStyle in the same request).
      if (body.resetMarkdownStyle === true) {
        mockSettings.markdownStyle = undefined;
        emit({
          type: "settings:updated",
          markdownStyle: undefined,
        });
      }
      if (
        body.themeId !== undefined
        || body.markdownStyle !== undefined
        || body.fileScrollMap !== undefined
        || body.compactToolBlocks !== undefined
        || body.enterIsSendNow !== undefined
      ) {
        emit({
          type: "settings:updated",
          ...(body.themeId !== undefined ? { themeId: body.themeId } : {}),
          ...(body.markdownStyle !== undefined ? { markdownStyle: body.markdownStyle } : {}),
          ...(body.fileScrollMap !== undefined ? { fileScrollMap: body.fileScrollMap } : {}),
          ...(body.compactToolBlocks !== undefined ? { compactToolBlocks: body.compactToolBlocks } : {}),
          ...(body.enterIsSendNow !== undefined ? { enterIsSendNow: body.enterIsSendNow } : {}),
        });
      }
      return permissionsResult ? { ok: true, permissions: permissionsResult } : { ok: true };
    },

    // ── Harness limits ──────────────────────────────────────────────────────────

    async getLimits(): Promise<LimitsSnapshot> {
      return mockLimits;
    },

    async refreshLimits(): Promise<LimitsRefreshResult> {
      return { started: true, retryAfterSecs: null, snapshot: mockLimits };
    },

    async setLimitSlots(slots: [LimitSlotRef, LimitSlotRef]): Promise<LimitsSnapshot> {
      mockLimits.slots = slots;
      emit({ type: "limits:updated", limits: mockLimits });
      return mockLimits;
    },

    // ── Skills ──────────────────────────────────────────────────────────────────

    async getSkills(): Promise<SkillsResponse> {
      return {
        skills: [],
        directories: [{ path: "/home/user/.claude/skills", skillCount: 0 }],
      };
    },

    // ── Create Project ──────────────────────────────────────────────────────────

    async createProject(body: CreateProjectBody): Promise<CreateProjectResponse> {
      const id = body.name;
      const newProject: Project = {
        id,
        name: body.name,
        path: `${body.dir || "/home/user/projects"}/${body.name}`,
        prefix: id.slice(0, 4),
        isGit: true,
        defaultBranch: "main",
        createdAt: nowIso(),
        hidden: false,
        lspEnabled: false,
      };
      projects.push(newProject);
      emit({ type: "project:created", project: structuredClone(newProject) });

      const response: CreateProjectResponse = { project: structuredClone(newProject) };

      // Mirror the daemon: `startAgent` spawns a worktree+session or a direct
      // session as part of this same call, so mock-mode navigates too.
      if (body.startAgent) {
        const { modeId, useWorktree, branch } = body.startAgent;
        if (useWorktree) {
          const wt: Worktree = {
            id: `wt-${Date.now()}`,
            projectId: id,
            branch: branch?.trim() || "feature",
            baseBranch: "main",
            baseSha: "mock-base-sha",
            createdAt: nowIso(),
            pinnedAt: null,
            hiddenAt: null,
            sortOrder: Date.now(),
            lspEnabled: false,
          };
          worktrees.push(wt);
          treeStore[wt.id] = { "": [] };
          emit({ type: "worktree:created", worktree: wt });

          const sess: Session = {
            // Independently generated (Decision 1) — never derived from the
            // worktree id, so mock-mode doesn't quietly keep the stale
            // `${wt.id}-m` id-shape assumption alive.
            id: `sess-main-${Date.now()}`,
            worktreeId: wt.id,
            projectId: id,
            modeId: modeId ?? null,
            type: "agent",
            name: null,
            isMain: true,
            state: "working",
            lifecycleState: "working",
            tmuxName: `tmux-${Date.now()}`,
            createdAt: nowIso(),
            sortOrder: Date.now(),
          };
          sessions.push(sess);
          emit({
            type: "session:created",
            sessionId: sess.id,
            worktreeId: wt.id,
            projectId: id,
            sessionType: "agent",
            mode: modeId,
            snapshot: sess,
          });
          response.worktree = wt;
          response.session = sess;
        } else {
          const sess: Session = {
            id: `sess-direct-${Date.now()}`,
            worktreeId: null,
            projectId: id,
            modeId: modeId ?? null,
            type: "agent",
            name: "direct 1",
            isMain: false,
            state: "working",
            lifecycleState: "working",
            tmuxName: `tmux-direct-${Date.now()}`,
            createdAt: nowIso(),
            sortOrder: Date.now(),
          };
          sessions.push(sess);
          emit({
            type: "session:created",
            sessionId: sess.id,
            worktreeId: null,
            projectId: id,
            sessionType: "agent",
            mode: modeId,
            snapshot: sess,
          });
          response.session = sess;
        }
      }

      return response;
    },

    // ── Filesystem autocomplete ──────────────────────────────────────────────────

    async fsComplete(path: string): Promise<FsCompleteResponse> {
      // Mirrors the daemon's completion rule (rust/vst-routes/src/fs.rs, A1a.8)
      // against a small fixed tree: bare `~` means `~/`; the raw input is split
      // at its LAST `/` into dir + prefix; the prefix match is case-insensitive.
      let resolved = path === "~" ? "~/" : path;
      if (resolved.startsWith("~/")) resolved = `${MOCK_HOME}/${resolved.slice(2)}`;

      if (!resolved.startsWith("/")) {
        return { base: resolved, entries: [], truncated: false };
      }

      const idx = resolved.lastIndexOf("/");
      const dir = idx <= 0 ? "/" : resolved.slice(0, idx);
      const prefix = resolved.slice(idx + 1);
      const prefixLower = prefix.toLowerCase();
      const dotTyped = prefix.startsWith(".");

      const children = MOCK_FS_TREE[dir] ?? [];
      const entries = children
        .filter((name) => name.toLowerCase().startsWith(prefixLower))
        .sort((a, b) => compareCompletionNames(a, b, dotTyped))
        .map((name) => ({ name, path: `${dir === "/" ? "" : dir}/${name}` }));

      // The fixed mock tree never exceeds MAX_ENTRIES, so this is always
      // false — kept as a real field (not hardcoded at call sites) so it
      // stays structurally identical to the daemon's response.
      return { base: dir, entries, truncated: false };
    },

    async checkFsPath(path: string): Promise<FsCheckResponse> {
      let resolved = path;
      if (resolved === "~") resolved = MOCK_HOME;
      else if (resolved.startsWith("~/")) resolved = `${MOCK_HOME}/${resolved.slice(2)}`;

      // Normalize away trailing slash for lookup
      if (resolved.endsWith("/") && resolved !== "/") {
        resolved = resolved.slice(0, -1);
      }

      const exists = !!MOCK_FS_TREE[resolved] || Object.keys(MOCK_FS_TREE).some(dir => dir.startsWith(resolved + "/"));
      const isDirectory = exists; // mock tree only contains directories
      const isGit = exists && (resolved.includes("project") || resolved.includes("code") || resolved.includes("proj-a") || resolved.includes("proj-b"));
      // Mock dirs are all "already has commits" when they're git — the
      // no-commits-yet hint branch is exercised in tests via a checkFsPath spy.
      const hasCommitsVal = isGit ? true : null;

      return { exists, isDirectory, isGit, hasCommits: hasCommitsVal };
    },

    // ── JSON agent chat (mock) ────────────────────────────────────────────────

    /** Mock of the client's forced re-replay (Retry): replays the full tail. */
    async reopenChat(sessionId: string): Promise<void> {
      await api.openChat(sessionId);
    },

    async openChat(sessionId: string, sinceSeq?: number): Promise<void> {
      const events = chatTranscripts.get(sessionId) ?? [];
      // The daemon sends a `session:tasks` snapshot on every chat:open branch (empty here: the mock tracks no tasks).
      mockTaskRev += 1;
      emit({ type: "session:tasks", sessionId, rev: mockTaskRev, tasks: [] });
      if (sinceSeq !== undefined) {
        const delta = events.filter((e) => (e.logSeq ?? -1) > sinceSeq);
        // Mirror the bounded forward page + cursor (socket-cycling fix): the
        // mock replays the whole delta but reports no more pages.
        const nextSeq = delta.length ? delta[delta.length - 1]!.logSeq : undefined;
        emit({
          type: "chat:replay",
          sessionId,
          events: structuredClone(delta),
          ...(nextSeq !== undefined ? { nextSeq } : {}),
          hasMore: false,
        });
        return;
      }
      // Bounded tail cursor mirror: the mock has no turn indexing, so replay all
      // and report no older rows (hasMore:false).
      const oldestSeq = events.length ? events[0]!.logSeq : undefined;
      emit({
        type: "chat:replay",
        sessionId,
        events: structuredClone(events),
        ...(oldestSeq !== undefined ? { oldestSeq } : {}),
        hasMore: false,
      });
    },

    async closeChat(_sessionId: string): Promise<void> {},

    async sendChat(
      sessionId: string,
      message: string,
      attachmentIds?: string[],
      queue?: boolean,
      mentions?: Mention[],
      threadIds?: string[],
      clientMessageId?: string,
      _sendNow?: boolean,
    ): Promise<SendChatResponse> {
      // Mirrors the daemon: a repeat of (session, clientMessageId) returns the
      // original result and emits nothing.
      const dedupeKey = clientMessageId ? `${sessionId}:${clientMessageId}` : null;
      const seen = dedupeKey ? sentByClientId.get(dedupeKey) : undefined;
      if (seen) return seen;
      const turnId = `turn-${++mockTurnSeq}`;
      let comments: SentComments | undefined;
      if (threadIds?.length) {
        // A busy agent queues a queued send: the drafts stay `sending` until it is promoted or cancelled.
        // Without `queue` the running turn is steered and the comments are sent at once.
        const busy = sessions.find((x) => x.id === sessionId)?.state === "working";
        comments = commentSends.beginSend(sessionId, threadIds);
        if (busy && queue) {
          queuedSends.set(turnId, comments.sendId);
          const queued: SendChatResponse = { turnId, queuePosition: 1, delivery: "queued" };
          if (dedupeKey) sentByClientId.set(dedupeKey, queued);
          return queued;
        }
        commentSends.finishSend(comments.sendId, turnId);
      }
      const userEvent: NormalizedEvent = {
        id: `evt-${Date.now()}-${mockTurnSeq}`,
        sessionId,
        ts: nowIso(),
        provider: "claude",
        kind: "user",
        role: "user",
        text: message,
        turnId,
        ...(attachmentIds?.length
          ? { attachments: attachmentIds.map((id) => ({ id, name: id, path: `/uploads/${id}`, size: 0, mime: "application/octet-stream" })) }
          : {}),
        ...(mentions?.length ? { mentions } : {}),
        ...(comments ? { comments } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
      };
      api.__test.pushChatEvent(sessionId, userEvent);
      emit({ type: "session:message", sessionId, event: userEvent });
      const result: SendChatResponse = { turnId, queuePosition: 0 };
      if (dedupeKey) sentByClientId.set(dedupeKey, result);
      return result;
    },

    async stopChat(_sessionId: string, _turnId?: string): Promise<{ ok: true; stopped?: boolean }> {
      return { ok: true, stopped: true };
    },

    async dismissNotice(_sessionId: string): Promise<void> {
      // no-op in mock
    },

    async promoteNotice(_sessionId: string): Promise<void> {
      // no-op in mock
    },

    async cancelQueuedTurn(_sessionId: string, turnId: string): Promise<{ ok: true }> {
      const sendId = queuedSends.get(turnId);
      if (sendId) commentSends.cancelSend(sendId);
      queuedSends.delete(turnId);
      return { ok: true };
    },

    async beginEditQueuedTurn(sessionId: string, turnId: string): Promise<BeginEditResponse> {
      const events = chatTranscripts.get(sessionId) ?? [];
      // Last `user` event for this turn wins (mirrors edited-supersede semantics).
      const userEv = [...events].reverse().find((e) => e.kind === "user" && e.turnId === turnId);
      const sendId = queuedSends.get(turnId);
      return {
        turnId,
        ...(sendId ? { comments: commentSends.sentComments(sendId) } : {}),
        message: userEv?.text ?? "",
        attachments: userEv?.attachments ?? [],
        mentions: userEv?.mentions,
        queueIndex: 0,
      };
    },

    async resubmitQueuedTurn(
      sessionId: string,
      turnId: string,
      body: { edited: boolean; message?: string; attachmentIds?: string[]; mentions?: Mention[]; keepComments?: boolean },
    ): Promise<{ ok: true; turnId: string }> {
      if (body.keepComments === false) {
        const sendId = queuedSends.get(turnId);
        if (sendId) commentSends.cancelSend(sendId);
        queuedSends.delete(turnId);
      }
      if (body.edited) {
        const userEvent: NormalizedEvent = {
          id: `evt-${Date.now()}-${++mockTurnSeq}`,
          sessionId,
          ts: nowIso(),
          provider: "claude",
          kind: "user",
          role: "user",
          text: body.message ?? "",
          turnId,
          edited: true,
          ...(body.attachmentIds?.length
            ? { attachments: body.attachmentIds.map((id) => ({ id, name: id, path: `/uploads/${id}`, size: 0, mime: "application/octet-stream" })) }
            : {}),
          ...(body.mentions?.length ? { mentions: body.mentions } : {}),
        };
        api.__test.pushChatEvent(sessionId, userEvent);
        emit({ type: "session:message", sessionId, event: userEvent });
      }
      return { ok: true, turnId };
    },

    async promoteQueuedTurn(_sessionId: string, turnId: string): Promise<{ ok: true; turnId: string }> {
      return { ok: true, turnId };
    },

    async forkChat(
      sessionId: string,
      turnId: string,
      message: string,
      attachmentIds?: string[],
    ): Promise<{ ok: true; turnId: string }> {
      // Truncate at the forked turn: everything from that turn onward is dropped
      // (superseded), then the edited message runs as a fresh turn (mirrors R3.4).
      const events = chatTranscripts.get(sessionId) ?? [];
      const forkIdx = events.findIndex((e) => e.turnId === turnId);
      const supersededTurnIds = new Set<string>();
      if (forkIdx >= 0) {
        for (const e of events.slice(forkIdx)) if (e.turnId) supersededTurnIds.add(e.turnId);
        chatTranscripts.set(sessionId, events.slice(0, forkIdx));
      }
      emit({ type: "session:fork", sessionId, supersededTurnIds: [...supersededTurnIds] });
      const newTurnId = `turn-${++mockTurnSeq}`;
      const userEvent: NormalizedEvent = {
        id: `evt-${Date.now()}-${mockTurnSeq}`,
        sessionId,
        ts: nowIso(),
        provider: "claude",
        kind: "user",
        role: "user",
        text: message,
        turnId: newTurnId,
        ...(attachmentIds?.length
          ? { attachments: attachmentIds.map((id) => ({ id, name: id, path: `/uploads/${id}`, size: 0, mime: "application/octet-stream" })) }
          : {}),
      };
      api.__test.pushChatEvent(sessionId, userEvent);
      emit({ type: "session:message", sessionId, event: userEvent });
      return { ok: true, turnId: newTurnId };
    },

    async setSessionModel(
      _sessionId: string,
      model: string | null,
    ): Promise<{ ok: true; model: string | null }> {
      return { ok: true, model };
    },

    async setSessionChannel(
      sessionId: string,
      channel: Channel,
      modeId?: string,
    ): Promise<{ ok: true; channel: Channel }> {
      const s = sessions.find((x) => x.id === sessionId);
      if (!s) throw new ApiError("not found", 404);
      if (s.type !== "agent") throw new ApiError("only agent sessions can switch channel", 400);

      // Idempotent no-op: the daemon returns `ok` for current == target BEFORE
      // any mode validation, so the mock must not throw mode_not_found for an
      // already-json session whose mode was deleted (review #16).
      if ((s.channel ?? "tmux") === channel) return { ok: true, channel };

      if (channel === "tmux" && modeId) {
        throw new ApiError("modeId is only accepted when switching to json", 400);
      }

      let targetModeId: string | undefined;
      let targetModeIcon: string | null | undefined;

      if (channel === "json") {
        if (modeId) {
          const resolvedMode = modes.find((m) => m.id === modeId || m.name === modeId);
          if (!resolvedMode) {
            throw new ApiError(`Mode '${modeId}' not found`, 400, "mode_not_found");
          }
          // The daemon gates a supplied modeId through the CLI's supports_json
          // capability too (ChannelError::JsonUnsupported) — mirror it here
          // (review #16).
          if (CLI_SUPPORTS_JSON[resolvedMode.cli] === false) {
            throw new ApiError(
              `Rich Chat (json) is not supported for CLI '${resolvedMode.cli}'`,
              400,
            );
          }
          targetModeId = resolvedMode.id;
          targetModeIcon = resolvedMode.icon ?? null;
        } else {
          if (!s.modeId) {
            throw new ApiError(
              "Session has no mode; JSON chat requires an agent mode",
              400,
              "no_mode",
            );
          }
          const existingMode = modes.find((m) => m.id === s.modeId);
          if (!existingMode) {
            throw new ApiError(`Mode '${s.modeId}' not found`, 400, "mode_not_found");
          }
        }
      }

      s.channel = channel;
      s.useTmux = channel === "tmux";
      if (targetModeId !== undefined) {
        s.modeId = targetModeId;
        s.modeIcon = targetModeIcon;
      }

      // Mirror the switch to other tabs (R1.7): patch the session record + meta.
      emit({
        type: "session:updated",
        sessionId,
        channel,
        ...(targetModeId !== undefined
          ? { modeId: targetModeId, modeIcon: targetModeIcon }
          : {}),
      });
      emit({
        type: "session:meta",
        sessionId,
        meta: {
          sessionId,
          channel,
          cli: "claude",
          turnState: "idle",
          queueDepth: 0,
          queuedTurnIds: [],
          editingTurnIds: [],
        },
      });
      return { ok: true, channel };
    },

    async uploadAttachments(_sessionId: string, files: File[]): Promise<UploadAttachmentsResponse> {
      const attachments: Attachment[] = files.map((f, i) => ({
        id: `att-${Date.now()}-${i}`,
        name: f.name,
        path: `/mock/uploads/${f.name}`,
        size: f.size,
        mime: f.type || "application/octet-stream",
      }));
      return { attachments };
    },

    async deleteAttachment(_sessionId: string, _uploadId: string): Promise<{ ok: true }> {
      return { ok: true };
    },

    async getTranscript(sessionId: string): Promise<TranscriptResponse> {
      return { events: structuredClone(chatTranscripts.get(sessionId) ?? []) };
    },

    /** Canned task output (the mock tracks no real tasks; the dev simulator seeds the store directly). */
    async getTaskOutput(_sessionId: string, taskId: string, _tail = 200): Promise<TaskOutput> {
      if (taskId.startsWith("missing")) throw new ApiError("task not found", 404, "TASK_NOT_FOUND");
      if (taskId.startsWith("unavailable")) throw new ApiError("output unavailable", 409, "OUTPUT_UNAVAILABLE");
      return {
        lines: ["   Compiling vst-types v0.1.0", "   Compiling vst-daemon v0.1.0", "    Finished release [optimized] target(s)"],
        truncated: false,
        outputKind: "file",
        path: `/tmp/claude-1000/mock/tasks/${taskId}.output`,
      };
    },

    async getTranscriptPage(
      sessionId: string,
      beforeSeq: number,
      limit = 20,
    ): Promise<TranscriptPage> {
      const events = chatTranscripts.get(sessionId) ?? [];
      const older = events.filter((e) => (e.logSeq ?? -1) < beforeSeq);
      const page = older.slice(Math.max(0, older.length - limit));
      return {
        events: structuredClone(page),
        ...(page.length ? { oldestSeq: page[0]!.logSeq } : {}),
        hasMore: page.length < older.length,
      };
    },

    async getTranscriptSince(sessionId: string, sinceSeq: number): Promise<TranscriptSincePage> {
      return mockGetTranscriptSince(chatTranscripts.get(sessionId) ?? [], sinceSeq);
    },

    async getTranscriptAll(sessionId: string): Promise<TranscriptResponse> {
      return { events: structuredClone(chatTranscripts.get(sessionId) ?? []) };
    },

    async searchTranscript(
      sessionId: string,
      params: {
        q: string;
        scope?: TranscriptSearchScope;
        after?: string;
        limit?: number;
        snippets?: "0" | "1" | boolean;
      },
    ): Promise<TranscriptSearchPage> {
      const allEvents = chatTranscripts.get(sessionId) ?? [];
      return mockSearchTranscript(allEvents, params);
    },

    async getTranscriptAround(
      sessionId: string,
      aroundSeq: number,
    ): Promise<TranscriptAroundPage> {
      const allEvents = chatTranscripts.get(sessionId) ?? [];
      return mockGetTranscriptAround(allEvents, aroundSeq);
    },

    async getTranscriptOutline(sessionId: string): Promise<TranscriptOutlineSummary> {
      return mockTranscriptOutline(chatTranscripts.get(sessionId) ?? []);
    },

    async getTranscriptOutlineWindow(
      sessionId: string,
      params: { from: number; limit?: number },
    ): Promise<TranscriptOutlineWindow> {
      return mockTranscriptOutlineWindow(chatTranscripts.get(sessionId) ?? [], params);
    },

    async getMeta(sessionId: string): Promise<SessionMeta> {
      return {
        sessionId,
        channel: "json",
        cli: "claude",
        turnState: "idle",
        queueDepth: 0,
        queuedTurnIds: [],
        editingTurnIds: [],
      };
    },

    async getScheduledMessages(sessionId: string): Promise<ScheduleSnapshot> {
      return structuredClone(scheduleOf(sessionId));
    },

    async scheduleMessage(
      sessionId: string,
      message: string,
      fireAt: string,
      _attachmentIds?: string[],
      threadIds?: string[],
    ): Promise<{ id: string; fireAt: string }> {
      const session = sessions.find((x) => x.id === sessionId);
      const channel = scheduleChannelOf(sessionId);
      if (channel === "tmux") {
        const cli = modes.find((m) => m.id === session?.modeId)?.cli;
        // Driven by the CLI list's `supportsTerminalDelivery` (the same flag the UI reads), never by a CLI name.
        const supported = (await this.getSupportedClis()).find((c) => c.id === cli)?.supportsTerminalDelivery === true;
        if (!supported) {
          throw mockScheduleError(
            "Scheduling isn't supported for this agent yet",
            400,
            "TERMINAL_DELIVERY_UNSUPPORTED",
          );
        }
        if (session?.state === "exited") {
          throw mockScheduleError("The agent has exited", 400, "AGENT_EXITED");
        }
        if (session?.state === "done") {
          throw mockScheduleError("Agent is marked done", 409, "DONE");
        }
      }
      if (Date.parse(fireAt) <= Date.now()) {
        throw mockScheduleError("Pick a time in the future.", 400, "BAD_REQUEST");
      }
      const id = `sched-${Date.now()}-${scheduleOf(sessionId).scheduledSends.length}`;
      const commentCount = threadIds?.length ? commentSends.beginSend(sessionId, threadIds, id).items.length : 0;
      scheduleOf(sessionId).scheduledSends.push({
        id,
        message,
        fireAt,
        channel,
        phase: "scheduled",
        origin: "schedule",
        ...(commentCount ? { commentCount } : {}),
      });
      pushSchedule(sessionId);
      return { id, fireAt };
    },

    async cancelScheduledMessage(sessionId: string, scheduleId: string): Promise<{ ok: true }> {
      const snap = scheduleOf(sessionId);
      commentSends.cancelSend(scheduleId);
      snap.scheduledSends = snap.scheduledSends.filter((r) => r.id !== scheduleId);
      pushSchedule(sessionId);
      return { ok: true };
    },

    async editScheduledMessage(
      sessionId: string,
      scheduleId: string,
      patch: { fireAt: string },
    ): Promise<{ ok: true }> {
      const row = scheduleOf(sessionId).scheduledSends.find((r) => r.id === scheduleId);
      if (row) {
        row.fireAt = patch.fireAt;
        pushSchedule(sessionId);
      }
      return { ok: true };
    },

    async sendScheduledNow(sessionId: string, scheduleId: string): Promise<{ ok: true }> {
      const snap = scheduleOf(sessionId);
      const row = snap.scheduledSends.find((r) => r.id === scheduleId);
      if (!row) throw mockScheduleError("Scheduled message not found", 404, "TURN_NOT_FOUND");
      const finish = () => {
        snap.scheduledSends = snap.scheduledSends.filter((r) => r.id !== scheduleId);
        if (row.channel === "tmux") {
          snap.scheduledSent = [
            ...snap.scheduledSent,
            { id: row.id, message: row.message, fireAt: row.fireAt, sentAt: nowIso(), channel: "tmux", origin: "schedule" },
          ];
        }
        pushSchedule(sessionId);
      };
      if (row.channel === "tmux" && seed.simulateOutput !== false) {
        // Terminal delivery: held until the agent is ready, then pasted.
        row.phase = "waiting";
        pushSchedule(sessionId);
        setTimeout(() => {
          row.phase = "pasting";
          pushSchedule(sessionId);
          setTimeout(finish, 1200);
        }, 1500);
      } else {
        finish();
      }
      return { ok: true };
    },

    async retryScheduledMessage(sessionId: string, scheduleId: string): Promise<{ ok: true }> {
      const snap = scheduleOf(sessionId);
      const failed = snap.scheduledFailed.find((r) => r.id === scheduleId);
      if (failed) {
        snap.scheduledFailed = snap.scheduledFailed.filter((r) => r.id !== scheduleId);
        snap.scheduledSends.push({
          id: failed.id,
          message: failed.message,
          fireAt: new Date().toISOString(),
          ...(failed.channel ? { channel: failed.channel } : {}),
          phase: "scheduled",
          origin: "schedule",
        });
        pushSchedule(sessionId);
      }
      return { ok: true };
    },

    async dismissScheduledMessage(sessionId: string, scheduleId: string): Promise<{ ok: true }> {
      const snap = scheduleOf(sessionId);
      snap.scheduledFailed = snap.scheduledFailed.filter((r) => r.id !== scheduleId);
      pushSchedule(sessionId);
      return { ok: true };
    },

    /** Test/dev hook: replace a session's scheduled-send state and push it, e.g. to
     *  simulate Terminal waiting / pasting / sent / failed rows without a daemon. */
    mockSetScheduleSnapshot(sessionId: string, snapshot: ScheduleSnapshot): void {
      scheduleState.set(sessionId, structuredClone(snapshot));
      pushSchedule(sessionId);
    },

    subscribe(sessionIds: string[]): () => void {
      for (const id of sessionIds) {
        subscribed.add(id);
        const s = sessions.find((x) => x.id === id);
        if (s?.state === "working") {
          startOutputSimulation(id);
        }
      }
      return () => {
        for (const id of sessionIds) {
          subscribed.delete(id);
          const t = outputTimers.get(id);
          if (t) {
            clearInterval(t);
            outputTimers.delete(id);
          }
        }
      };
    },

    on(type: WSEvent["type"] | "auth:expired" | "ws:open" | "*", handler: (e: WSEvent) => void): () => void {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(handler);
      return () => {
        const set = listeners.get(type);
        if (!set) return;
        set.delete(handler);
        if (set.size === 0) listeners.delete(type);
      };
    },

    startConnection(): void {},
    getConnectionState(): ConnectionState {
      return connState;
    },
    subscribeConnection(handler: (s: ConnectionState) => void): () => void {
      handler(connState);
      connListeners.add(handler);
      return () => {
        connListeners.delete(handler);
      };
    },
    retryConnection(): void {
      connState = "connecting";
      for (const h of connListeners) h(connState);
    },
    mockSetConnectionState(s: ConnectionState): void {
      connState = s;
      for (const h of connListeners) h(connState);
    },

    // Auth — mock always succeeds (no auth in test/mock mode)
    async login(_token: string): Promise<void> {},
    async logout(): Promise<void> {},
    async checkAuthStatus(): Promise<"authed"> { return "authed"; },

    // Mobile / tunnel — stubs for mock mode
    async getTunnelStatus(_opts?: { binary?: boolean }): Promise<TunnelState> { return tunnelState; },
    async enableTunnel(): Promise<TunnelState & { tunnelUrl: string }> { return { enabled: true, tunnelUrl: "https://mock.trycloudflare.com" }; },
    async disableTunnel(): Promise<void> {},
    async getMobileQr(): Promise<MobileQrResponse> { return { qrUrl: "https://mock.trycloudflare.com/mobile-auth?code=mock", expiresAt: Date.now() + 30_000 }; },
    async getLocalQr(): Promise<LocalQrResponse> { return { qrUrl: "http://192.168.1.42:7421/mobile-auth?code=mock-local", expiresAt: Date.now() + 30_000, connectionType: "lan" }; },
    async getNetworkAccess(): Promise<NetworkAccess> { return { enabled: mockNetworkAccess }; },
    async setNetworkAccess(enabled: boolean): Promise<NetworkAccess> { mockNetworkAccess = enabled; return { enabled }; },
    async revokeAllBrowserSessions(): Promise<{ ok: boolean; browserEpoch: number }> { return { ok: true, browserEpoch: 0 }; },
    async listAuthSessions(): Promise<{ sessions: AuthSession[]; isDesktop: boolean; currentScope?: string; currentTokenId?: string }> { return { sessions: [], isDesktop: true, currentScope: "tauri", currentTokenId: undefined }; },
    async revokeAuthSession(_tokenId: string): Promise<void> {},
    async renameAuthSession(tokenId: string, _label: string | null): Promise<void> { throw new ApiError(`Session '${tokenId}' not found`, 404); },
    async updateMachine(body: PatchMachineBody): Promise<Machine> {
      // `undefined` keeps, `null`/"" returns to the detected value.
      if (body.name !== undefined) {
        machine = { ...machine, name: body.name || detectedMachine.name, nameSource: body.name ? "user" : "detected" };
      }
      if (body.kind !== undefined) {
        machine = { ...machine, kind: body.kind || detectedMachine.kind, kindSource: body.kind ? "user" : "detected" };
      }
      emit({ type: "machine:updated", machine: { ...machine } });
      return { ...machine };
    },

    // Tailscale serve — stubs for mock mode
    async getTailscaleStatus(): Promise<TailscaleStatus> { return { state: "connected_no_serve", httpsUrl: "https://machine.mock.ts.net", setupCommand: "tailscale serve --bg --yes --https=443 http://127.0.0.1:7421" }; },
    async enableTailscaleServe(): Promise<EnableTailscaleResponse> { return { httpsUrl: "https://machine.mock.ts.net", enabled: true }; },
    async disableTailscaleServe(): Promise<{ enabled: false }> { return { enabled: false }; },
    async getTailscaleQr(): Promise<TailscaleQrResponse> { return { qrUrl: "https://machine.mock.ts.net/mobile-auth?code=mock-tailscale", expiresAt: Date.now() + 30_000 }; },
    async runTailscaleUp(): Promise<TailscaleUpResponse> { return { stdout: "", stderr: "", exitCode: 0, timedOut: false, loginUrl: null }; },

    // --- Spaces, Vibes, folders, base layouts (stateful; see mockSpaces / mockVibes / mockFolders) ---
    ...spacesMock.api,
    ...vibesMock.api,
    ...foldersMock.api,
    /** A new space also keeps the layout it was saved with. */
    async createSpace(body: CreateSpaceBody): Promise<Space> {
      const space = await spacesMock.api.createSpace(body);
      if (body.layout !== undefined) foldersMock.setSpaceLayout(space.id, body.layout);
      return space;
    },

    // --- Project icons and machine ---
    async getMachine(): Promise<Machine | null> {
      return { ...machine };
    },
    async patchProject(id: string, body: PatchProjectBody): Promise<{ ok: true; project: Project }> {
      const project = projects.find((p) => p.id === id);
      if (!project) throw new ApiError("not found", 404);
      if (body.hidden !== undefined) project.hidden = body.hidden;
      if (body.icon !== undefined) project.icon = body.icon;
      if (body.iconPlaceholder !== undefined) project.iconPlaceholder = body.iconPlaceholder;
      emit({ type: "project:updated", project: structuredClone(project) });
      return { ok: true, project: structuredClone(project) };
    },
    async setProjectIcon(id: string, body: PostProjectIconBody): Promise<{ ok: true; project: Project }> {
      const project = projects.find((p) => p.id === id);
      if (!project) throw new ApiError("not found", 404);
      if (body.ifUnset && (project.icon || project.iconPlaceholder)) return { ok: true, project: structuredClone(project) };
      if (body.path) project.icon = body.path.startsWith("file:") ? body.path : `file:${body.path}`;
      else if (body.placeholder) {
        project.icon = null;
        project.iconPlaceholder = body.placeholder;
      }
      emit({ type: "project:updated", project: structuredClone(project) });
      return { ok: true, project: structuredClone(project) };
    },
    async getProjectIconBlob(id: string): Promise<Blob> {
      if (!projects.find((p) => p.id === id)?.icon) throw new ApiError("not found", 404);
      return new Blob(
        ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="gray"/></svg>'],
        { type: "image/svg+xml" },
      );
    },

    // --- Session viewed / undone / parent (mock) ---
    async markSessionViewed(id: string): Promise<SessionViewedResponse> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      const now = nowIso();
      s.lastViewedAt = now;
      emit({ type: "session:viewed", sessionId: id, lastViewedAt: now });
      return { ok: true, lastViewedAt: now };
    },
    async undoneSession(id: string): Promise<SessionUndoneResponse> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      if (s.lifecycleState !== "done") throw new ApiError("not_done", 400, "not_done");
      s.lifecycleState = "idle";
      s.state = "idle";
      emit({ type: "session:state", sessionId: id, state: "idle" });
      return { ok: true, session: s };
    },
    async patchSessionParent(id: string, body: PatchSessionParentBody): Promise<PatchSessionParentResult> {
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new ApiError("not found", 404);
      s.parentSessionId = body.parentSessionId ?? null;
      emit({ type: "session:updated", sessionId: id, parentSessionId: s.parentSessionId });
      return { ok: true, session: s };
    },
  };

  if (seed.revampDemo) {
    seedRevampDemo(api, sessions, (s) => registerSession(s, { dir: s.dir }));
    api.__devices.drive("sim:IPHONE-17", "sess-agent2");
  }

  return api;
}

export type MockApi = ReturnType<typeof createMockApi>;
