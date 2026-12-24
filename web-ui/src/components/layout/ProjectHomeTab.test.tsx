import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  _bindDashboardLayoutApi,
  resetDashboardLayoutStore,
  seedDashboardLayoutStore,
  useDashboardLayoutStore,
} from "@/store/dashboardLayoutStore";
import { createMockApi } from "@/api/mock";
import type { Project, PrStatus, Session, Worktree } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useModesStore } from "@/store/modesStore";
import { ProjectHomeTab, type ProjectHomeTabProps } from "./ProjectHomeTab";

// ProjectHomeTab navigates to `/draft/:id` after creating a worktree draft.
// Mock useNavigate so the component renders without a Router ancestor and
// tests can assert on the navigation target.
const mockNavigate = vi.fn();
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => mockNavigate };
});

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "p1",
    name: "Project One",
    path: "/home/dev/p1",
    prefix: "p1",
    isGit: true,
    defaultBranch: "main",
    createdAt: new Date(0).toISOString(),
    hidden: false,
    lspEnabled: false,
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    worktreeId: null,
    projectId: "p1",
    modeId: "mode-1",
    type: "agent",
    isMain: false,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: "s1",
    createdAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function makeWorktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: "wt-1",
    projectId: "p1",
    branch: "wt-1",
    baseBranch: "main",
    baseSha: "abc",
    createdAt: new Date(0).toISOString(),
    pinnedAt: null,
    hiddenAt: null,
    mainSessionId: "wt-1-m",
    lspEnabled: false,
    ...overrides,
  };
}

function renderTab(props: Partial<ProjectHomeTabProps> = {}) {
  const api = createMockApi();
  const { rerender } = render(
    <ProjectHomeTab
      api={api}
      project={makeProject()}
      sessions={[]}
      worktrees={[]}
      {...props}
    />,
  );
  // Re-render with the project currently held in the server store — mimics
  // Workspace re-deriving `project` from the store after applyProjectUpdated.
  const rerenderProjectFromStore = (projectId = makeProject().id) => {
    const stored = useServerStore.getState().projects.find((p) => p.id === projectId);
    if (!stored) throw new Error(`no stored project ${projectId}`);
    rerender(
      <ProjectHomeTab api={api} project={stored} sessions={[]} worktrees={[]} />,
    );
  };
  return { api, rerender, rerenderProjectFromStore };
}

const NEW_WORKTREE = "New agent in worktree";
const NEW_DIRECT = "New direct agent";describe("ProjectHomeTab — Phase 2 (git status, quick actions, empty state)", () => {
  beforeEach(() => {
    resetDashboardLayoutStore();
    // Seed the store's project so applyProjectUpdated (git-init) has a record to
    // update — Workspace re-derives `project` from this store.
    useServerStore.setState({ projects: [makeProject()], worktrees: [], sessions: [], loaded: false });
    useModesStore.getState()._reset();
    mockNavigate.mockReset();
  });

  it("2.T2 — non-git project renders warning, enabled git init, disabled New worktree", () => {
    renderTab({ project: makeProject({ isGit: false, defaultBranch: undefined }) });
    expect(screen.getByText("⚠ Not a git repo")).toBeTruthy();
    const gitInit = screen.getByRole("button", { name: "Run git init" });
    expect((gitInit as HTMLButtonElement).disabled).toBe(false);
    const newWorktree = screen.getByRole("button", { name: NEW_WORKTREE });
    expect((newWorktree as HTMLButtonElement).disabled).toBe(true);
    expect(newWorktree.getAttribute("title")).toBe("Run git init first");
  });

  it("2.T3 — git init success flips the header and enables New worktree", async () => {
    const { api, rerenderProjectFromStore } = renderTab({ project: makeProject({ isGit: false, defaultBranch: undefined }) });
    const spy = vi.spyOn(api, "gitInitProject").mockResolvedValue({ ok: true, isGit: true, defaultBranch: "main" });

    await userEvent.click(screen.getByRole("button", { name: "Run git init" }));

    expect(spy).toHaveBeenCalledWith("p1");
    // Workspace re-derives `project` from the store after applyProjectUpdated —
    // ProjectHomeTab derives its git status purely from the `project` prop.
    await waitFor(() => {
      expect(useServerStore.getState().projects.find((p) => p.id === "p1")?.isGit).toBe(true);
    });
    rerenderProjectFromStore("p1");
    await waitFor(() => expect(screen.getByText("✓ main")).toBeTruthy());
    expect(screen.queryByText("⚠ Not a git repo")).toBeNull();
    const newWorktree = screen.getByRole("button", { name: NEW_WORKTREE });
    expect((newWorktree as HTMLButtonElement).disabled).toBe(false);
    spy.mockRestore();
  });

  it("regression — re-rendering with a different project shows that project's git status, not stale state", async () => {
    // Regression for the Overview-tab state leak (fixed by keying ProjectHomeTab
    // by project.id in Workspace.tsx + removing the local gitStatus override).
    // Even WITHOUT the key (i.e. the same mounted instance re-rendered with a
    // different project prop — the worst case that leaked), the git status must
    // derive purely from the current `project`, not from stale local state left
    // over from a previous git-init on another project.
    const { api, rerender } = renderTab({ project: makeProject({ id: "pA", isGit: false, defaultBranch: undefined }) });
    const spy = vi.spyOn(api, "gitInitProject").mockResolvedValue({ ok: true, isGit: true, defaultBranch: "main" });

    // git-init project A; Workspace re-derives `project` from the store.
    await userEvent.click(screen.getByRole("button", { name: "Run git init" }));
    rerender(
      <ProjectHomeTab
        api={api}
        project={makeProject({ id: "pA", isGit: true, defaultBranch: "main" })}
        sessions={[]}
        worktrees={[]}
      />,
    );
    await waitFor(() => expect(screen.getByText("✓ main")).toBeTruthy());

    // Switch to project B (non-git) — same tree position, no remount.
    rerender(
      <ProjectHomeTab
        api={api}
        project={makeProject({ id: "pB", isGit: false, defaultBranch: undefined })}
        sessions={[]}
        worktrees={[]}
      />,
    );

    // Must show B's status, not A's stale "✓ main".
    expect(screen.getByText("⚠ Not a git repo")).toBeTruthy();
    expect(screen.queryByText("✓ main")).toBeNull();
    const newWorktree = screen.getByRole("button", { name: NEW_WORKTREE });
    expect((newWorktree as HTMLButtonElement).disabled).toBe(true);
    spy.mockRestore();
  });

  it("2.T4 — git-init rejection shows inline error, retry still works", async () => {
    const { api, rerenderProjectFromStore } = renderTab({ project: makeProject({ isGit: false, defaultBranch: undefined }) });
    const spy = vi
      .spyOn(api, "gitInitProject")
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ ok: true, isGit: true, defaultBranch: "main" });

    await userEvent.click(screen.getByRole("button", { name: "Run git init" }));

    await waitFor(() =>
      expect(screen.getByText(/Could not initialize git/)).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Run git init" })).toBeTruthy();

    // Retry succeeds.
    await userEvent.click(screen.getByRole("button", { name: "Run git init" }));
    await waitFor(() => {
      expect(useServerStore.getState().projects.find((p) => p.id === "p1")?.isGit).toBe(true);
    });
    rerenderProjectFromStore("p1");
    await waitFor(() => expect(screen.getByText("✓ main")).toBeTruthy());
    spy.mockRestore();
  });

  it("2.T5 (revised, item 3 DECIDED) — New direct agent opens a DRAFT tab, never creates a live session", async () => {
    const { api } = renderTab();
    const draft = makeSession({ id: "sess-new", state: "drafting", draftConfig: { entryPoint: "tab", channel: "json" } });
    const draftSpy = vi.spyOn(api, "createDraftSession").mockResolvedValue(draft);
    const directSpy = vi.spyOn(api, "createDirectSession");
    const setActiveSpy = vi.spyOn(useWorkspaceStore.getState(), "setActiveSession");

    await userEvent.click(screen.getByRole("button", { name: NEW_DIRECT }));

    await waitFor(() => expect(setActiveSpy).toHaveBeenCalledWith("sess-new"));
    expect(draftSpy).toHaveBeenCalledWith({
      target: "direct",
      projectId: "p1",
      type: "agent",
      draftConfig: { entryPoint: "tab", channel: "json" },
    });
    expect(directSpy).not.toHaveBeenCalled();

    draftSpy.mockRestore();
    directSpy.mockRestore();
    setActiveSpy.mockRestore();
  });

  it("2.T6 (revised) — both quick actions are enabled without a mode check (DraftComposer resolves its own mode)", () => {
    renderTab();
    expect((screen.getByRole("button", { name: NEW_WORKTREE }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: NEW_WORKTREE }).getAttribute("title")).toBeNull();
    expect((screen.getByRole("button", { name: NEW_DIRECT }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("2.T7 — empty project renders the two quick actions and guidance text, no bucket sections", () => {
    renderTab({ worktrees: [], sessions: [] });
    expect(screen.getByRole("button", { name: NEW_WORKTREE })).toBeTruthy();
    expect(screen.getByRole("button", { name: NEW_DIRECT })).toBeTruthy();
    expect(screen.getByText(/no worktrees or direct agents yet/i)).toBeTruthy();
  });

  it("2.T8 — New agent in worktree creates a worktree DRAFT, applies it to the store, THEN navigates to its composer", async () => {
    const { api } = renderTab();
    const draft = makeSession({
      id: "draft-wt",
      state: "drafting",
      draftConfig: { entryPoint: "worktree", worktreeChoice: "new", channel: "json" },
    });
    const draftSpy = vi.spyOn(api, "createDraftSession").mockResolvedValue(draft);
    const createWtSpy = vi.spyOn(api, "createWorktree");
    const applySpy = vi.spyOn(useServerStore.getState(), "applySessionCreated");

    await userEvent.click(screen.getByRole("button", { name: NEW_WORKTREE }));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/draft/draft-wt"));
    expect(draftSpy).toHaveBeenCalledWith({
      target: "direct",
      projectId: "p1",
      type: "agent",
      draftConfig: { entryPoint: "worktree", worktreeChoice: "new", channel: "json" },
    });
    // No worktree is created until the draft is started.
    expect(createWtSpy).not.toHaveBeenCalled();
    expect(applySpy).toHaveBeenCalledWith(draft);
    // applySessionCreated must run before navigating, so DraftComposer sees draftConfig.
    expect(applySpy.mock.invocationCallOrder[0]!).toBeLessThan(mockNavigate.mock.invocationCallOrder[0]!);

    draftSpy.mockRestore();
    createWtSpy.mockRestore();
    applySpy.mockRestore();
  });

  it("2.T9 — New agent in worktree is disabled while the draft request is in flight (no double-create)", async () => {
    const { api } = renderTab();
    let resolve!: (s: Session) => void;
    const draftSpy = vi
      .spyOn(api, "createDraftSession")
      .mockReturnValue(new Promise<Session>((r) => { resolve = r; }));

    const btn = screen.getByRole("button", { name: NEW_WORKTREE }) as HTMLButtonElement;
    await userEvent.click(btn);
    await waitFor(() => expect(btn.disabled).toBe(true));
    await userEvent.click(btn);
    expect(draftSpy).toHaveBeenCalledTimes(1);

    resolve(makeSession({ id: "draft-wt", state: "drafting" }));
    await waitFor(() => expect(btn.disabled).toBe(false));
    draftSpy.mockRestore();
  });

  it("2.T10 — draft creation failure shows an inline error and re-enables the button", async () => {
    const { api } = renderTab();
    const draftSpy = vi.spyOn(api, "createDraftSession").mockRejectedValue(new Error("boom"));

    await userEvent.click(screen.getByRole("button", { name: NEW_WORKTREE }));

    await waitFor(() => expect(screen.getByText(/Could not start a new draft/)).toBeTruthy());
    expect(mockNavigate).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: NEW_WORKTREE }) as HTMLButtonElement).disabled).toBe(false);
    draftSpy.mockRestore();
  });
});

describe("ProjectHomeTab — mixed worktree + direct-agent cards", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDashboardLayoutStore();
    seedDashboardLayoutStore({
      hasDoc: true,
      layoutStatus: "ready",
      expandedWorktrees: ["wt-1", "wt-2"],
    });
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
    useWorkspaceStore.setState({ sessionStates: {} });
    useModesStore.getState()._reset();
    mockNavigate.mockReset();
  });

  // The cards read from the central stores, NOT from the `sessions`/`worktrees`
  // props (which only drive the empty state), so these tests seed the server store.
  function seedServer({
    sessions,
    worktrees,
  }: {
    sessions: Session[];
    worktrees: Worktree[];
  }) {
    useServerStore.setState({
      projects: [makeProject()],
      worktrees,
      sessions,
      loaded: true,
    });
  }

  it("a direct agent with a live sessionStates override renders as a working card", () => {
    const direct = makeSession({ id: "d1", name: "Direct One", state: "idle", lifecycleState: "idle" });
    seedServer({ sessions: [direct], worktrees: [] });
    useWorkspaceStore.setState({ sessionStates: { d1: "working" } });

    renderTab({ sessions: [direct] });

    const working = screen.getByText("working").closest("section")!;
    expect(within(working).getByRole("link", { name: "Direct One" })).toBeInTheDocument();
    expect(within(working).getAllByLabelText("status: working")).toHaveLength(1);
  });

  it("direct agents share a status group with worktrees; no separate section, no switch, no project line", () => {
    const wt = makeWorktree({ id: "wt-1" });
    const wtSess = makeSession({ id: "wt-sess", worktreeId: "wt-1", state: "waiting_for_human" });
    const direct = makeSession({ id: "d1", name: "Direct One", state: "waiting_for_human" });
    seedServer({ sessions: [wtSess, direct], worktrees: [wt] });

    renderTab({ sessions: [wtSess, direct], worktrees: [wt] });

    const needsYou = screen.getByText("needs you").closest("section")!;
    expect(within(needsYou).getByRole("link", { name: "wt-1" })).toBeInTheDocument();
    expect(within(needsYou).getByRole("link", { name: "Direct One" })).toBeInTheDocument();
    expect(screen.queryByText("Direct agents")).toBeNull();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByText("Project One", { selector: ".wcard__path-text, .acard__project" })).toBeNull();
  });

  it("3.T5 — a worktree session on a branch with an open PR renders under pr created", () => {
    const wt = makeWorktree({ id: "wt-1", branch: "wt-1" });
    const pr: PrStatus = { state: "open", checkedAt: new Date(0).toISOString(), prBranch: "wt-1" };
    const wtMain = makeSession({
      id: "wt-main",
      name: "PR Agent",
      worktreeId: "wt-1",
      isMain: true,
      state: "idle",
      lifecycleState: "idle",
      pr,
    });
    seedServer({ sessions: [wtMain], worktrees: [wt] });

    renderTab({ sessions: [], worktrees: [wt] });

    const prSection = screen.getByText("pr created").closest("section");
    expect(prSection).not.toBeNull();
    expect(within(prSection!).getByRole("link", { name: "wt-1" })).toBeInTheDocument();
  });

  it("3.T1 — a worktree with 2 sessions both in the pr bucket shows exactly 1 card in pr created", () => {
    const wt = makeWorktree({ id: "wt-1", branch: "feature-pr" });
    const pr: PrStatus = { state: "open", checkedAt: new Date(0).toISOString(), prBranch: "feature-pr" };
    const s1 = makeSession({
      id: "s1",
      name: "Agent 1",
      worktreeId: "wt-1",
      isMain: true,
      state: "idle",
      lifecycleState: "idle",
      pr,
    });
    const s2 = makeSession({
      id: "s2",
      name: "Agent 2",
      worktreeId: "wt-1",
      isMain: false,
      state: "idle",
      lifecycleState: "idle",
      pr,
    });
    seedServer({ sessions: [s1, s2], worktrees: [wt] });

    renderTab({ sessions: [], worktrees: [wt] });

    const prSection = screen.getByText("pr created").closest("section");
    expect(prSection).not.toBeNull();
    expect(within(prSection!).getByRole("link", { name: "feature-pr" })).toBeInTheDocument();
    expect(within(prSection!).getAllByRole("link", { name: "feature-pr" })).toHaveLength(1);
  });

  it("the filter next to the New agent buttons hides direct agents and saves it to the daemon", async () => {
    const direct = makeSession({ id: "d1", name: "Direct One" });
    seedServer({ sessions: [direct], worktrees: [] });

    const { api } = renderTab({ sessions: [direct], worktrees: [] });
    const put = vi.spyOn(api, "putDashboardLayout");
    act(() => {
      resetDashboardLayoutStore();
      _bindDashboardLayoutApi(api);
      seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready" });
    });
    const filter = screen.getByRole("button", { name: "Filter" });
    expect(filter.closest(".project-home__actions")).not.toBeNull();
    expect(screen.getByRole("link", { name: "Direct One" })).toBeInTheDocument();

    await userEvent.click(filter);
    expect(screen.getAllByRole("menuitemcheckbox")).toHaveLength(1);
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show direct agents" }));
    expect(screen.queryByRole("link", { name: "Direct One" })).toBeNull();
    expect(screen.getByText(/Direct agents are hidden by the filter/)).toBeInTheDocument();
    expect(put).toHaveBeenCalledWith({ hideDirectAgentProjects: [direct.projectId] }, expect.any(String));

    cleanup();
    act(() => {
      resetDashboardLayoutStore();
      seedDashboardLayoutStore({ hiddenDirectAgentProjects: [direct.projectId!], hasDoc: true, layoutStatus: "ready" });
    });
    renderTab({ sessions: [direct], worktrees: [] });
    expect(screen.queryByRole("link", { name: "Direct One" })).toBeNull();
    act(() => resetDashboardLayoutStore());
  });

  it("Home unchecked leaves the project dashboard unchanged (regression)", async () => {
    const direct = makeSession({ id: "d1", name: "Direct One" });
    seedServer({ sessions: [direct], worktrees: [] });
    act(() => seedDashboardLayoutStore({ hideDirectAgentsOnHome: true }));
    renderTab({ sessions: [direct], worktrees: [] });
    expect(screen.getByRole("button", { name: "Filter" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Direct One" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(screen.getByRole("menuitemcheckbox", { name: "Show direct agents" })).toHaveAttribute("aria-checked", "true");
  });

  it("project A unchecked leaves Home's flag and project B unchanged (regression)", async () => {
    const pA = makeProject({ id: "pA", name: "A" });
    const pB = makeProject({ id: "pB", name: "B", path: "/home/dev/pB" });
    const dA = makeSession({ id: "dA", name: "Direct A", projectId: "pA" });
    const dB = makeSession({ id: "dB", name: "Direct B", projectId: "pB" });
    useServerStore.setState({ projects: [pA, pB], worktrees: [], sessions: [dA, dB], loaded: true });

    const { api } = renderTab({ project: pA, sessions: [dA], worktrees: [] });
    const put = vi.spyOn(api, "putDashboardLayout");
    act(() => {
      resetDashboardLayoutStore();
      _bindDashboardLayoutApi(api);
      seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready" });
    });
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show direct agents" }));
    expect(screen.queryByRole("link", { name: "Direct A" })).toBeNull();
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith({ hideDirectAgentProjects: ["pA"] }, expect.any(String));
    const { layout } = useDashboardLayoutStore.getState();
    expect(layout.hideDirectOnHome).toBe(false);
    expect([...layout.hiddenDirectProjects]).toEqual(["pA"]);

    // Project B's dashboard still shows its direct agent and its own box is checked.
    cleanup();
    renderTab({ project: pB, sessions: [dB], worktrees: [] });
    expect(screen.getByRole("link", { name: "Direct B" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(screen.getByRole("menuitemcheckbox", { name: "Show direct agents" })).toHaveAttribute("aria-checked", "true");
    act(() => resetDashboardLayoutStore());
  });

  it("is disabled offline and not offered when the daemon has no layout pref", async () => {
    const direct = makeSession({ id: "d1", name: "Direct One" });
    seedServer({ sessions: [direct], worktrees: [] });
    act(() => seedDashboardLayoutStore({ online: false }));
    renderTab({ sessions: [direct], worktrees: [] });
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    const option = screen.getByRole("menuitemcheckbox", { name: "Show direct agents" });
    expect(option).toHaveAttribute("aria-disabled", "true");
    expect(option).toHaveAttribute("title", "Offline");

    cleanup();
    act(() => seedDashboardLayoutStore({ online: true, hasDoc: false, layoutStatus: "unsupported" }));
    renderTab({ sessions: [direct], worktrees: [] });
    expect(screen.queryByRole("button", { name: /^Filter/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Direct One" })).toBeInTheDocument();
  });

  it("excludes drafting direct sessions from the cards and from the empty state (regression)", () => {
    const draft = makeSession({
      id: "draft-d1",
      name: null,
      state: "drafting",
      lifecycleState: "drafting",
      draftConfig: { entryPoint: "tab", channel: "json" },
    });
    seedServer({ sessions: [draft], worktrees: [] });

    renderTab({ sessions: [draft], worktrees: [] });

    expect(document.querySelector(".acard")).toBeNull();
    expect(screen.getByText(/no worktrees or direct agents yet/i)).toBeTruthy();
  });

  it("item 1 — clicking a worktree agent row selects worktree + session and navigates", async () => {
    const wt = makeWorktree({ id: "wt-1" });
    const wtSess = makeSession({
      id: "wt-sess",
      name: "Worktree Agent",
      worktreeId: "wt-1",
      state: "idle",
      lifecycleState: "idle",
    });
    seedServer({ sessions: [wtSess], worktrees: [wt] });

    renderTab({ sessions: [], worktrees: [wt] });

    await userEvent.click(screen.getByRole("button", { name: /Worktree Agent/ }));
    expect(useWorkspaceStore.getState().activeWorktreeId).toBe("wt-1");
    expect(useWorkspaceStore.getState().activeSessionId).toBe("wt-sess");
    expect(mockNavigate).toHaveBeenCalledWith("/worktree/wt-1/wt-sess");
  });

  it("item 1 — clicking a direct-agent card opens its session", async () => {
    const direct = makeSession({ id: "d1", name: "Direct One" });
    seedServer({ sessions: [direct], worktrees: [] });

    renderTab({ sessions: [direct] });

    await userEvent.click(screen.getByRole("link", { name: "Direct One" }));
    expect(useWorkspaceStore.getState().activeSessionId).toBe("d1");
    expect(mockNavigate).toHaveBeenCalledWith("/project/p1/d1");
  });

  it("item 2 — a bucket row shows the owning worktree's label as a chip before the session name", () => {
    const wtNamed = makeWorktree({ id: "wt-1", name: "Fix login", branch: "feat/x" });
    const wtUnnamed = makeWorktree({ id: "wt-2", name: null, branch: "feat/y" });
    const sessNamed = makeSession({ id: "s-named", name: "Agent A", worktreeId: "wt-1", state: "idle", lifecycleState: "idle" });
    const sessUnnamed = makeSession({ id: "s-unnamed", name: "Agent B", worktreeId: "wt-2", state: "idle", lifecycleState: "idle" });
    seedServer({ sessions: [sessNamed, sessUnnamed], worktrees: [wtNamed, wtUnnamed] });

    renderTab({ sessions: [], worktrees: [wtNamed, wtUnnamed] });

    expect(screen.getByRole("link", { name: "Fix login" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "feat/y" })).toBeInTheDocument();
  });

  it("Collapse all is offered for the project's worktrees", () => {
    const wt = makeWorktree({ id: "wt-1" });
    const wtSess = makeSession({ id: "wt-sess", worktreeId: "wt-1", state: "working" });
    seedServer({ sessions: [wtSess], worktrees: [wt] });
    renderTab({ sessions: [wtSess], worktrees: [wt] });
    expect(screen.getByRole("button", { name: "Collapse all worktrees" })).toBeInTheDocument();
  });

  it("phone Overview keeps both Collapse all and Expand all buttons", () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      const wt = makeWorktree({ id: "wt-1" });
      const wtSess = makeSession({ id: "wt-sess", name: "WT Agent", worktreeId: "wt-1", state: "working" });
      seedServer({ sessions: [wtSess], worktrees: [wt] });
      renderTab({ sessions: [wtSess], worktrees: [wt] });
      expect(screen.getByRole("button", { name: "Collapse all worktrees" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Expand all worktrees" })).toBeInTheDocument();
    } finally {
      window.matchMedia = original;
    }
  });

  it("narrow Overview pane forces the list whatever was picked and hides the layout switch; a wide pane keeps the pick", () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const wt = makeWorktree({ id: "wt-1" });
    const wtSess = makeSession({ id: "wt-sess", name: "WT Agent", worktreeId: "wt-1", state: "working" });
    localStorage.setItem("dashboard:view", "kanban");
    try {
      Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 500 });
      seedServer({ sessions: [wtSess], worktrees: [wt] });
      renderTab({ sessions: [wtSess], worktrees: [wt] });
      expect(screen.queryByRole("button", { name: /Switch to (list|kanban) layout/ })).toBeNull();
      expect(document.querySelector(".dashboard-kanban")).toBeNull();
      cleanup();

      Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 700 });
      renderTab({ sessions: [wtSess], worktrees: [wt] });
      expect(screen.getByRole("button", { name: "Switch to list layout" })).toBeInTheDocument();
      expect(document.querySelector(".dashboard-kanban")).not.toBeNull();
      // The stored pick was never overwritten by the forced list.
      expect(localStorage.getItem("dashboard:view")).toBe("kanban");
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "clientWidth", desc);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
      localStorage.removeItem("dashboard:view");
    }
  });

  it("Phase 4 — failed chevron PUT shows DashboardPrefsToast in ProjectHomeTab", async () => {
    const wt = makeWorktree({ id: "wt-1" });
    const wtSess = makeSession({ id: "wt-sess", name: "WT Agent", worktreeId: "wt-1", state: "working" });
    seedServer({ sessions: [wtSess], worktrees: [wt] });

    const api = createMockApi();
    vi.spyOn(api, "putDashboardLayout").mockRejectedValue(new Error("boom"));
    _bindDashboardLayoutApi(api);
    render(
      <ProjectHomeTab api={api} project={makeProject()} sessions={[wtSess]} worktrees={[wt]} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Collapse worktree wt-1" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Could not save the dashboard layout"),
    );
  });
});
