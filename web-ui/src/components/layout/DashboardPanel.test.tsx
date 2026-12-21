import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ReactNode } from "react";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { createMockApi as createBaseMockApi } from "@/api/mock";
import { bucketForRollup } from "@/lib/bucketForRollup";

const createMockApi = createBaseMockApi;
import { DashboardPanel } from "./DashboardPanel";
import { useServerStore } from "@/hooks/useServerStore";
import { useServerSync } from "@/hooks/useServerSync";
import { useDashboardLayoutSync } from "@/hooks/useDashboardLayoutSync";
import { resetDashboardLayoutStore } from "@/store/dashboardLayoutStore";
import { useModesStore } from "@/store/modesStore";

describe("bucketForRollup (4.T1, inverted by 5.T3/D19, split by 6.T1/6.6)", () => {
  it("5.T3 — done + pr=merged lands in finished, NOT the pr bucket (D19 — done is terminal)", () => {
    expect(bucketForRollup("done", { state: "merged", checkedAt: "" })).toBe("finished");
  });

  it("exited + pr=open also lands in finished (D19 applies to exited too)", () => {
    expect(bucketForRollup("exited", { state: "open", checkedAt: "" })).toBe("finished");
  });

  it("working + pr=open stays in working — live activity wins", () => {
    expect(bucketForRollup("working", { state: "open", checkedAt: "" })).toBe("working");
  });

  it("idle + pr=open lands in the pr bucket", () => {
    expect(bucketForRollup("idle", { state: "open", checkedAt: "" })).toBe("pr");
  });

  it("6.T1 — waiting_for_human maps to needs-you", () => {
    expect(bucketForRollup("waiting_for_human", null)).toBe("needs-you");
  });

  it("6.T1 — idle + pr=draft/closed/none/null maps to idle, not needs-you", () => {
    expect(bucketForRollup("idle", { state: "draft", checkedAt: "" })).toBe("idle");
    expect(bucketForRollup("idle", { state: "closed", checkedAt: "" })).toBe("idle");
    expect(bucketForRollup("idle", { state: "none", checkedAt: "" })).toBe("idle");
    expect(bucketForRollup("idle", null)).toBe("idle");
  });

  it("done + no pr lands in finished", () => {
    expect(bucketForRollup("done", null)).toBe("finished");
  });
});

/** Mirrors production wiring (useServerSync lives in Workspace) so WS events
 *  emitted via api.__test.emit flow into the central store. */
function Harness({ api, children }: { api: ApiInstance; children: ReactNode }) {
  useServerSync(api);
  useDashboardLayoutSync(api);
  return <>{children}</>;
}

type MockApi = ReturnType<typeof createMockApi>;

function mount(api: MockApi) {
  return render(
    <MemoryRouter>
      <Harness api={api}>
        <DashboardPanel api={api} />
      </Harness>
    </MemoryRouter>,
  );
}

async function mountReady(api: MockApi = createMockApi()) {
  const view = mount(api);
  await waitFor(() => expect(document.querySelector('a[href="/worktree/wt-1"]')).not.toBeNull());
  return { api, ...view };
}

function addSession(api: MockApi, id: string, o: Partial<Session> = {}) {
  const worktreeId = o.worktreeId ?? null;
  act(() => {
    api.__test.emit({
      type: "session:created",
      sessionId: id,
      worktreeId,
      projectId: o.projectId ?? "proj-a",
      sessionType: "agent",
      snapshot: {
        id,
        worktreeId,
        projectId: "proj-a",
        modeId: "mode-1",
        type: "agent",
        name: id,
        isMain: false,
        state: "working",
        lifecycleState: "working",
        tmuxName: id,
        channel: "json",
        createdAt: new Date().toISOString(),
        ...o,
      },
    });
  });
}

const section = (label: string) =>
  screen.getByText(label, { selector: ".dashboard-section__label, .dashboard-section__label span" }).closest("section") as HTMLElement;
const hasSection = (label: string) =>
  screen.queryByText(label, { selector: ".dashboard-section__label, .dashboard-section__label span" }) != null;

const hideProjectA = (api: MockApi) =>
  act(() => {
    api.__test.emit({
      type: "project:updated",
      project: {
        id: "proj-a",
        name: "Proj A",
        path: "/home/dev/proj-a",
        prefix: "pa",
        isGit: true,
        defaultBranch: "main",
        createdAt: new Date().toISOString(),
        hidden: true,
        lspEnabled: false,
      },
    });
  });

describe("DashboardPanel", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDashboardLayoutStore();
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
    useModesStore.getState()._reset();
  });

  it("renders the tunnel indicator and project names on worktree cards", async () => {
    await mountReady();
    expect(await screen.findByText(/tunnel off/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Proj A/i).length).toBeGreaterThan(0);
  });

  it("2.T8 — a persisted enabled tunnel with no URL reads as off, and the poll does not probe the binary", async () => {
    const api = createMockApi();
    const getStatus = vi.spyOn(api, "getTunnelStatus").mockResolvedValue({ enabled: true, tunnelUrl: null });
    mount(api);
    expect(await screen.findByText(/tunnel off/i)).toBeInTheDocument();
    expect(getStatus).toHaveBeenCalled();
    for (const call of getStatus.mock.calls) expect(call[0]).toBeUndefined();
  });

  it("has no Worktrees | Agents switch and no project cards or projects section", async () => {
    const { container } = await mountReady();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(container.querySelector(".wcard--project, .dashboard-card--project, a[href='/project/proj-a']")).toBeNull();
    expect(screen.queryByText("projects")).toBeNull();
  });

  it("renders working and idle sections, with finished hidden until toggled", async () => {
    await mountReady();
    expect(hasSection("working")).toBe(true);
    expect(hasSection("idle")).toBe(true);
    expect(hasSection("finished")).toBe(false);
    await userEvent.click(screen.getByRole("checkbox", { name: /show finished/i }));
    expect(hasSection("finished")).toBe(true);
  });

  it.each([
    ["working", "working"],
    ["waiting_for_human", "needs you"],
    ["idle", "idle"],
  ] as const)("a %s direct agent gets its own card under %s, linking to its session", async (state, label) => {
    const { api } = await mountReady();
    addSession(api, "Solo", { state, lifecycleState: state });
    await waitFor(() => {
      const link = within(section(label)).getByRole("link", { name: "Solo" });
      expect(link).toHaveAttribute("href", "/project/proj-a/Solo");
      const card = link.closest("article")!;
      expect(card.querySelector(".dtag")?.textContent).toBe("direct");
      expect(card.querySelector(".acard__project")?.textContent).toBe("Proj A");
      expect(card.querySelector("[aria-expanded], .wcard__chev")).toBeNull();
    });
  });

  it("orders the groups needs you, working, idle", async () => {
    const { api, container } = await mountReady();
    addSession(api, "Asker", { state: "waiting_for_human", lifecycleState: "waiting_for_human" });
    await waitFor(() => {
      const labels = Array.from(container.querySelectorAll(".dashboard-section__label")).map((n) => n.textContent);
      expect(labels).toEqual(["needs you", "working", "idle"]);
    });
  });

  it("a direct agent's band shows its own last tool call", async () => {
    const { api } = await mountReady();
    addSession(api, "Writer", { lastTool: { name: "Edit", detail: "plan.md" } });
    await waitFor(() => {
      const card = screen.getByRole("link", { name: "Writer" }).closest("article")!;
      expect(card.querySelector(".acard__band .acard__act")?.textContent).toBe("Editing plan.md");
    });
  });

  it("a direct agent on a non-system account shows the account mark", async () => {
    const { api } = await mountReady();
    addSession(api, "Work Agent", { accountId: "acc_1a2b3c4d" });
    await waitFor(() => {
      expect(document.querySelector(".acard__trail .account-chip[role='img']")).not.toBeNull();
    });
  });

  it("a direct agent's PR is never rendered or bucketed", async () => {
    const { api } = await mountReady();
    addSession(api, "Direct PR", { state: "idle", lifecycleState: "idle" });
    act(() => {
      api.__test.emit({ type: "session:updated", sessionId: "Direct PR", pr: { state: "open", checkedAt: new Date().toISOString() } });
    });
    await waitFor(() => expect(within(section("idle")).getByRole("link", { name: "Direct PR" })).toBeInTheDocument());
    expect(hasSection("pr created")).toBe(false);
    expect(document.querySelector(".acard--direct .pr-chip")).toBeNull();
  });

  describe("Show direct agents filter (Home)", () => {
    const openMenu = () => userEvent.click(screen.getByRole("button", { name: /^Filter/ }));
    const option = () => screen.getByRole("menuitemcheckbox", { name: "Show direct agents" });

    it("is on by default and hides direct-agent cards when turned off", async () => {
      const { api } = await mountReady();
      addSession(api, "Solo");
      expect(await screen.findByRole("link", { name: "Solo" })).toBeInTheDocument();
      await openMenu();
      expect(option()).toHaveAttribute("aria-checked", "true");
      await userEvent.click(option());
      expect(option()).toHaveAttribute("aria-checked", "false");
      expect(screen.queryByRole("link", { name: "Solo" })).toBeNull();
      expect(document.querySelector('a[href="/worktree/wt-1"]')).not.toBeNull();
    });

    it("is ONE checkbox for the whole list, hiding every project's direct agents (regression)", async () => {
      const { api } = await mountReady();
      addSession(api, "Solo A");
      addSession(api, "Solo B", { projectId: "proj-b" });
      expect(await screen.findByRole("link", { name: "Solo A" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Solo B" })).toBeInTheDocument();
      await openMenu();
      const items = within(screen.getByRole("menu")).getAllByRole("menuitemcheckbox");
      expect(items).toHaveLength(1);
      expect(items[0]).toHaveAccessibleName("Show direct agents");
      expect(within(screen.getByRole("menu")).queryByText(/Proj A|Proj B/)).toBeNull();
      await userEvent.click(option());
      expect(screen.queryByRole("link", { name: "Solo A" })).toBeNull();
      expect(screen.queryByRole("link", { name: "Solo B" })).toBeNull();
    });

    it("hides direct agents in the kanban view too", async () => {
      localStorage.setItem("dashboard:view", "kanban");
      const { api } = await mountReady();
      addSession(api, "Solo");
      expect(await screen.findByRole("link", { name: "Solo" })).toBeInTheDocument();
      await openMenu();
      await userEvent.click(option());
      expect(screen.queryByRole("link", { name: "Solo" })).toBeNull();
    });

    it("is saved to the daemon as hideDirectAgentsOnHome only, and remembered across mounts", async () => {
      const first = await mountReady();
      const put = vi.spyOn(first.api, "putDashboardLayout");
      addSession(first.api, "Solo");
      expect(await screen.findByRole("link", { name: "Solo" })).toBeInTheDocument();
      await openMenu();
      await userEvent.click(option());
      expect(put).toHaveBeenCalledWith({ hideDirectAgentsOnHome: true }, expect.any(String));
      await waitFor(async () => expect((await first.api.getDashboardLayout())?.hideDirectAgentsOnHome).toBe(true));
      expect((await first.api.getDashboardLayout())?.hiddenDirectAgentProjects).toEqual([]);
      expect(localStorage.getItem("dashboard:showDirectAgents")).toBeNull();
      first.unmount();

      resetDashboardLayoutStore();
      const api2 = createMockApi();
      vi.spyOn(api2, "getDashboardLayout").mockResolvedValue({
        ...(await first.api.getDashboardLayout())!,
      });
      await mountReady(api2);
      addSession(api2, "Solo");
      expect(await screen.findByRole("button", { name: "Filter (direct agents hidden)" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Solo" })).toBeNull();
      await openMenu();
      expect(option()).toHaveAttribute("aria-checked", "false");
    });

    it("ignores project dashboards' filters: a project unchecked there still shows on Home", async () => {
      const api = createMockApi();
      await api.putDashboardLayout({ hideDirectAgentProjects: ["proj-a"] }, "other-device");
      await mountReady(api);
      addSession(api, "Solo A");
      expect(await screen.findByRole("link", { name: "Solo A" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Filter" })).toBeInTheDocument();
      await openMenu();
      expect(option()).toHaveAttribute("aria-checked", "true");

      // Unchecking Home leaves the project list exactly as it was.
      await userEvent.click(option());
      await waitFor(async () => expect((await api.getDashboardLayout())?.hideDirectAgentsOnHome).toBe(true));
      expect((await api.getDashboardLayout())?.hiddenDirectAgentProjects).toEqual(["proj-a"]);
    });

    it("follows another device's change", async () => {
      const { api } = await mountReady();
      addSession(api, "Solo");
      expect(await screen.findByRole("link", { name: "Solo" })).toBeInTheDocument();
      await act(async () => {
        await api.putDashboardLayout({ hideDirectAgentsOnHome: true }, "other-device");
      });
      await waitFor(() => expect(screen.queryByRole("link", { name: "Solo" })).toBeNull());
    });

    it("is disabled while offline", async () => {
      const { api } = await mountReady();
      addSession(api, "Solo");
      expect(await screen.findByRole("link", { name: "Solo" })).toBeInTheDocument();
      const put = vi.spyOn(api, "putDashboardLayout");
      act(() => api.mockSetConnectionState("offline"));
      await openMenu();
      expect(option()).toHaveAttribute("aria-disabled", "true");
      expect(option()).toHaveAttribute("title", "Offline");
      await userEvent.click(option());
      expect(put).not.toHaveBeenCalled();
      expect(option()).toHaveAttribute("aria-checked", "true");
    });

    it("is not offered when the daemon has no layout pref", async () => {
      const api = createMockApi();
      vi.spyOn(api, "getDashboardLayout").mockResolvedValue(null);
      await mountReady(api);
      await waitFor(() => expect(screen.queryByRole("button", { name: /^Filter/ })).toBeNull());
    });

    it("closes on Escape and on a click outside", async () => {
      await mountReady();
      await openMenu();
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("menu")).toBeNull();
      await openMenu();
      await userEvent.click(document.body);
      expect(screen.queryByRole("menu")).toBeNull();
    });
  });

  it("moves a worktree card between groups when session:state fires", async () => {
    const { api } = await mountReady();
    expect(within(section("working")).getAllByText("Proj A")).toHaveLength(1);
    act(() => api.__test.emit({ type: "session:state", sessionId: "sess-main", state: "idle" }));
    await waitFor(() => expect(hasSection("working")).toBe(false));
    expect(within(section("idle")).getAllByText("Proj A").length).toBeGreaterThan(0);
  });

  it("PR set on the isMain session alone moves the worktree card into the PR group", async () => {
    const { api } = await mountReady();
    act(() => {
      api.__test.emit({ type: "session:state", sessionId: "sess-main", state: "idle" });
      api.__test.emit({
        type: "session:updated",
        sessionId: "sess-main",
        pr: { state: "open", checkedAt: new Date().toISOString(), prBranch: "wt-1" },
      });
    });
    await waitFor(() => {
      expect(section("pr created").querySelectorAll('a[href="/worktree/wt-1"]')).toHaveLength(1);
      expect(within(section("pr created")).getAllByLabelText(/status: pr-open/i)).toHaveLength(1);
    });
  });

  it("excludes an archived session's worktree card", async () => {
    const { api } = await mountReady();
    act(() => api.__test.emit({ type: "session:updated", sessionId: "sess-wt3-main", archivedAt: new Date().toISOString() }));
    await waitFor(() => expect(document.querySelector('a[href="/worktree/wt-3"]')).toBeNull());
  });

  it("an archived waiting_for_human session does not place its worktree under needs you", async () => {
    const { api } = await mountReady();
    act(() => {
      api.__test.emit({ type: "session:state", sessionId: "sess-wt3-main", state: "waiting_for_human" });
      api.__test.emit({ type: "session:updated", sessionId: "sess-wt3-main", archivedAt: new Date().toISOString() });
    });
    await waitFor(() => expect(document.querySelector('a[href="/worktree/wt-3"]')).toBeNull());
    expect(hasSection("needs you")).toBe(false);
  });

  it("an idle worktree whose PR merges moves into the PR group", async () => {
    const { api } = await mountReady();
    expect(hasSection("pr created")).toBe(false);
    act(() => {
      api.__test.emit({
        type: "session:updated",
        sessionId: "sess-wt3-main",
        pr: { state: "merged", checkedAt: new Date().toISOString(), prBranch: "wt-main" },
      });
    });
    await waitFor(() => expect(section("pr created").querySelector('a[href="/worktree/wt-3"]')).not.toBeNull());
  });

  it("a DONE worktree's PR merging does NOT pull it out of finished", async () => {
    const { api } = await mountReady();
    act(() => {
      api.__test.emit({
        type: "session:updated",
        sessionId: "sess-wt2-main",
        pr: { state: "merged", checkedAt: new Date().toISOString(), prBranch: "wt-2" },
      });
    });
    expect(hasSection("pr created")).toBe(false);
    await userEvent.click(screen.getByLabelText(/show finished/i));
    await waitFor(() => expect(section("finished").querySelector('a[href="/worktree/wt-2"]')).not.toBeNull());
  });

  it("excludes a hidden project's worktree and direct-agent cards", async () => {
    const { api } = await mountReady();
    addSession(api, "Hide Me");
    expect(await screen.findByRole("link", { name: "Hide Me" })).toBeInTheDocument();
    hideProjectA(api);
    await waitFor(() => expect(document.querySelector('a[href="/worktree/wt-1"]')).toBeNull());
    expect(screen.queryByRole("link", { name: "Hide Me" })).toBeNull();
    expect(screen.queryByText("Proj A")).toBeNull();
    expect(document.querySelector('a[href="/worktree/wt-3"]')).not.toBeNull();
  });

  it.each([
    ["list", "section.dashboard-section"],
    ["kanban", ".dashboard-kanban__col"],
  ])("%s view caps a group at 10 cards before expand, full length after", async (view, groupSelector) => {
    localStorage.setItem("dashboard:view", view);
    const { api } = await mountReady();
    for (let i = 1; i <= 15; i++) addSession(api, `Extra ${i}`);
    const group = screen.getByText("working").closest(groupSelector) as HTMLElement;
    const count = () => group.querySelectorAll(".dashboard-card-shell").length;
    await waitFor(() => expect(count()).toBe(10));
    await userEvent.click(group.querySelector(".dashboard-more-btn")!);
    await waitFor(() => expect(count()).toBe(16));
  });

  it("renders kanban column headers in group order, with icons and counts without brackets", async () => {
    localStorage.setItem("dashboard:view", "kanban");
    const { container } = await mountReady();
    const headers = Array.from(container.querySelectorAll(".dashboard-kanban__col-header"));
    expect(headers.map((h) => h.querySelector(".dashboard-kanban__col-title")?.textContent)).toEqual(["needs you", "working", "pr created", "idle"]);
    for (const h of headers) {
      expect(h.querySelector(".dashboard-kanban__col-icon")).not.toBeNull();
      expect(h.querySelector(".dashboard-kanban__col-count")?.textContent).not.toMatch(/[()]/);
    }
  });
});
