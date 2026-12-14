import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { ApiInstance } from "@/api";
import { createMockApi } from "@/api/mock";
import { VcsPanel, prStatusMessage } from "./VcsPanel";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { resetVcsCache } from "@/components/vcs/vcsCacheStore";
import { resetVcsRevalidation } from "@/components/vcs/useVcsCommits";
import { copyText } from "@/lib/copyText";
import type { CommitLogEntry, PrErrorKind, PrInfo, Project, PrStatus, SubmoduleInfo, Worktree } from "@/api/types";

vi.mock("@/lib/copyText", () => ({ copyText: vi.fn(async () => true) }));

/** Builds `count` synthetic commits, newest first, all on-branch unless overridden. */
function makeCommits(count: number, opts: { isOnBranch?: (i: number) => boolean } = {}): CommitLogEntry[] {
  const isOnBranch = opts.isOnBranch ?? (() => true);
  return Array.from({ length: count }, (_, i) => ({
    // Padded with "x" (never "0") so e.g. index 1 and 10 can't collapse into
    // the same padded string the way zero-padding after a numeric suffix can.
    sha: `sha-${i}-`.padEnd(40, "x"),
    shortSha: `sha-${i}`.slice(0, 7),
    authorName: "Ada Lovelace",
    authorEmail: "ada@example.com",
    date: new Date(2026, 0, 1, 12, 0, 0, -i * 1000).toISOString(),
    subject: `commit #${i}`,
    body: `commit #${i}`,
    insertions: 1,
    deletions: 0,
    hasBinaryChanges: false,
    isOnBranch: isOnBranch(i),
  }));
}

/**
 * A `listCommits` stub backed by a per-worktree commit pool, honoring the
 * `limit` argument the way the real API does (`.slice(0, limit)`) rather than
 * returning the whole pool regardless of what was asked for — this is what
 * makes assertions like "80 total < 101 requested, so there's no more" (the
 * `limit + 1` lookahead contract `VcsPanel` relies on) actually meaningful.
 */
function limitAwareListCommits(pools: Record<string, CommitLogEntry[]>) {
  return vi.fn(async (worktreeId: string, limit = 200) => (pools[worktreeId] ?? []).slice(0, limit));
}

/** A promise plus its resolve/reject, for tests that need to control fetch timing. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function prStatusFixture(overrides: Partial<PrStatus> = {}): PrStatus {
  return {
    state: "none",
    checkedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("prStatusMessage", () => {
  it("renders a distinct row per PR poll state", () => {
    const cases: Array<[PrErrorKind | undefined, string]> = [
      ["no_credentials", "No GitHub credentials — run gh auth login"],
      ["auth", "GitHub token can't access this repo"],
      ["not_found", "Repo not visible to configured accounts"],
      ["transient", "PR lookup failed, retrying…"],
      ["unsupported", "Unsupported GitHub host — PR status unavailable"],
    ];
    for (const [kind, text] of cases) {
      expect(prStatusMessage(prStatusFixture({ errorKind: kind }))?.text).toBe(text);
    }
  });

  it("has no row for a healthy status", () => {
    expect(prStatusMessage(prStatusFixture())).toBeNull();
    expect(prStatusMessage(null)).toBeNull();
  });

  it("flags a held last-known value as stale, with the last check in the tooltip", () => {
    const message = prStatusMessage(
      prStatusFixture({
        state: "open",
        number: 7,
        url: "https://github.com/acme/repo/pull/7",
        staleSince: "2026-01-02T00:00:00.000Z",
      }),
    );
    expect(message?.text).toContain("stale");
    expect(message?.title).toContain("2026-01-01T00:00:00.000Z");
  });

  it("shows the stale marker even when a failure kind is also held", () => {
    const message = prStatusMessage(
      prStatusFixture({ errorKind: "not_found", staleSince: "2026-01-02T00:00:00.000Z" }),
    );
    expect(message?.text).toContain("stale");
  });
});

describe("prStatusMessage", () => {
  it("renders a distinct row per PR poll state", () => {
    const cases: Array<[PrErrorKind | undefined, string]> = [
      ["no_credentials", "No GitHub credentials — run gh auth login"],
      ["auth", "GitHub token can't access this repo"],
      ["not_found", "Repo not visible to configured accounts"],
      ["transient", "PR lookup failed, retrying…"],
      ["unsupported", "Unsupported GitHub host — PR status unavailable"],
    ];
    for (const [kind, text] of cases) {
      expect(prStatusMessage(prStatusFixture({ errorKind: kind }))?.text).toBe(text);
    }
  });

  it("has no row for a healthy status", () => {
    expect(prStatusMessage(prStatusFixture())).toBeNull();
    expect(prStatusMessage(null)).toBeNull();
  });

  it("flags a held last-known value as stale, with the last check in the tooltip", () => {
    const message = prStatusMessage(
      prStatusFixture({
        state: "open",
        number: 7,
        url: "https://github.com/acme/repo/pull/7",
        staleSince: "2026-01-02T00:00:00.000Z",
      }),
    );
    expect(message?.text).toContain("stale");
    expect(message?.title).toContain("2026-01-01T00:00:00.000Z");
  });

  it("shows the stale marker even when a failure kind is also held", () => {
    const message = prStatusMessage(
      prStatusFixture({ errorKind: "not_found", staleSince: "2026-01-02T00:00:00.000Z" }),
    );
    expect(message?.text).toContain("stale");
  });
});

/** Rows currently rendered in the commit list (not the submodules section). */
const rows = () => Array.from(document.querySelectorAll<HTMLElement>(".vcs-list > li.vcs-row"));

/** The api spies this file needs; `listCommits` answers from a per-worktree pool, honouring `limit`. */
function apiFor(pools: Record<string, CommitLogEntry[]>, extra: { submodules?: SubmoduleInfo[]; pr?: PrInfo | null } = {}) {
  const api = createMockApi();
  const listCommits = vi
    .spyOn(api, "listCommits")
    .mockImplementation(limitAwareListCommits(pools) as unknown as ApiInstance["listCommits"]);
  const getPr = vi.spyOn(api, "getPr").mockResolvedValue(extra.pr ?? null);
  const listSubmodules = vi.spyOn(api, "listSubmodules").mockResolvedValue(extra.submodules ?? []);
  const listChangedPaths = vi.spyOn(api, "listChangedPaths").mockResolvedValue([]);
  const getDiff = vi.spyOn(api, "getDiff").mockResolvedValue("diff --git a/src/App.tsx b/src/App.tsx\n");
  return { api, listCommits, getPr, listSubmodules, listChangedPaths, getDiff };
}

/** Selects a commit in the store, as a row click does (the docked sidebar opens on it). */
function selectCommit(worktreeId: string, sha: string, submodule?: string) {
  useWorkspaceStore.getState().setVcsSelectedCommit(worktreeId, sha, submodule);
}

beforeEach(() => {
  resetVcsCache();
  resetVcsRevalidation();
  useWorkspaceStore.setState({ vcsSelectedCommitByWorktree: {}, vcsSidebarVisibleByWorktree: {} });
});

describe("VcsPanel — commit list in the dock (nothing open)", () => {
  it("Requirement 1 — fewer than a page of commits: no Load button, header count matches, no Refresh button in the header", async () => {
    const { api } = apiFor({ "wt-1": makeCommits(12) });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(12));
    expect(document.querySelector(".vcs-sidebar__level--list .rail-header__count")).toHaveTextContent("12");
    expect(screen.queryByRole("button", { name: /Load 50 more/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh commits" })).toBeNull();
  });

  it("no commit selected: the VCS tab is still the docked layout — the list sits in the dock, the empty state in the content column", async () => {
    const { api } = apiFor({ "wt-1": makeCommits(3) });
    const { container } = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    const dock = container.querySelector(".files-left-pane-overlay") as HTMLElement;
    expect(dock).not.toBeNull();
    expect(dock.querySelector(".vcs-sidebar .vcs-list-pane > .rail-header")).not.toBeNull();
    expect(screen.getByRole("separator", { name: "Resize commits side panel" })).toBeInTheDocument();
    const content = container.querySelector(".files-panel__content") as HTMLElement;
    expect(content.querySelector(".vcs-empty")).toHaveTextContent("Pick a commit");
    expect(content.querySelector(".vcs-topbar")).not.toBeNull(); // the 35px bar is always there
    expect(container.querySelector(".vcs-commit-detail")).toBeNull();
    expect(container.querySelector(".preview-pane")).toBeNull();
  });

  it("Requirement 2 — more than a page of commits: exactly 50 rows and a Load 50 more button", async () => {
    const { api } = apiFor({ "wt-1": makeCommits(120, { isOnBranch: () => true }) });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    expect(screen.getByRole("button", { name: "Load 50 more" })).toBeInTheDocument();
  });

  it("Requirement 3 — Load 50 more fetches the next page (limit + 1 lookahead) and appends it", async () => {
    const { api, listCommits } = apiFor({ "wt-1": makeCommits(120, { isOnBranch: () => true }) });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await waitFor(() => expect(rows()).toHaveLength(100));
    expect(listCommits).toHaveBeenLastCalledWith("wt-1", 101, "worktree", undefined, "base");
  });

  it("Requirement 4 — a failed Load more keeps the rows on screen and shows the refresh bar with Retry, not a full-pane error", async () => {
    const { api, listCommits } = apiFor({ "wt-1": makeCommits(120, { isOnBranch: () => true }) });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    listCommits.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await screen.findByText(/Couldn’t refresh/);
    expect(rows()).toHaveLength(50);
    expect(screen.queryByText(/Failed to load commits/)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("Requirement 4b — Retry after a failed refresh clears the bar and refetches", async () => {
    const { api, listCommits } = apiFor({ "wt-1": makeCommits(12) });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(12));
    listCommits.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "View options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh now" }));
    await screen.findByText(/Couldn’t refresh/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/Couldn’t refresh/)).toBeNull());
    expect(rows()).toHaveLength(12);
  });

  it("Requirement 1a-1e — 'since main' is the default: only the branch's own commits; 'all history' shows the upstream with a 'from main' divider", async () => {
    const { api } = apiFor({ "wt-1": makeCommits(10, { isOnBranch: (i) => i < 4 }) });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(screen.getByRole("button", { name: "Commit range" })).toHaveTextContent("since main");
    expect(document.querySelector(".vcs-list__divider")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Commit range" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "all history" }));
    await waitFor(() => expect(rows()).toHaveLength(10));
    expect(document.querySelector(".vcs-list__divider")).toHaveTextContent("from main");
  });

  it("Requirement 1g — the dropdown falls back to 'main' when baseBranch is unset", async () => {
    const { api } = apiFor({ "wt-1": makeCommits(3) });
    render(<VcsPanel api={api} worktreeId="wt-1" />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.getByRole("button", { name: "Commit range" })).toHaveTextContent("since main");
  });

  it("Requirement 6 — switching worktreeId resets pagination back to one page, even after Load more advanced it", async () => {
    const { api, listCommits } = apiFor({
      "wt-1": makeCommits(120, { isOnBranch: () => true }),
      "wt-2": makeCommits(120, { isOnBranch: () => true }),
    });
    const { rerender } = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await waitFor(() => expect(rows()).toHaveLength(100));
    rerender(<VcsPanel api={api} worktreeId="wt-2" baseBranch="main" />);
    await waitFor(() => expect(listCommits).toHaveBeenLastCalledWith("wt-2", 51, "worktree", undefined, "base"));
    await waitFor(() => expect(rows()).toHaveLength(50));
  });

  it("Requirement 1f — Load more turns 'since main' OFF when the new page adds no branch commits", async () => {
    // 50 own commits, then 10 upstream: the first page is all own, so "Load more" adds only upstream.
    const pool = makeCommits(60, { isOnBranch: (i) => i < 50 });
    const { api } = apiFor({ "wt-1": pool });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await waitFor(() => expect(rows()).toHaveLength(60));
    expect(screen.getByRole("button", { name: "Commit range" })).toHaveTextContent("all history");
  });

  it("Requirement 1f (negative) — Load more that adds own commits leaves 'since main' ON", async () => {
    const pool = makeCommits(120, { isOnBranch: (i) => i < 70 });
    const { api } = apiFor({ "wt-1": pool });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await waitFor(() => expect(rows()).toHaveLength(70));
    expect(screen.getByRole("button", { name: "Commit range" })).toHaveTextContent("since main");
  });

  it("a stale in-flight Load more for the previous worktree never overwrites the new worktree's rows", async () => {
    const pool2 = makeCommits(3).map((c) => ({ ...c, subject: `wt2 ${c.subject}`, sha: `${c.sha}b` }));
    const { api, listCommits } = apiFor({ "wt-1": makeCommits(120, { isOnBranch: () => true }), "wt-2": pool2 });
    const { rerender } = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    const slow = deferred<CommitLogEntry[]>();
    listCommits.mockImplementationOnce(() => slow.promise);
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    rerender(<VcsPanel api={api} worktreeId="wt-2" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    await act(async () => {
      slow.resolve(makeCommits(101, { isOnBranch: () => true }));
      await slow.promise;
    });
    expect(rows()).toHaveLength(3);
    expect(screen.getByTitle("wt2 commit #0")).toBeInTheDocument();
  });

  it("a failed Load more with 'since main' on does not leave an armed check that flips it OFF on a later refresh", async () => {
    const pool = makeCommits(120, { isOnBranch: (i) => i < 70 });
    const { api, listCommits } = apiFor({ "wt-1": pool });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    listCommits.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await screen.findByText(/Couldn’t refresh/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/Couldn’t refresh/)).toBeNull());
    expect(screen.getByRole("button", { name: "Commit range" })).toHaveTextContent("since main");
  });

  it("cold open: skeleton rows in the row shape, no count and no 'Loading commits…' text", async () => {
    const pending = deferred<CommitLogEntry[]>();
    const api = createMockApi();
    vi.spyOn(api, "listCommits").mockReturnValue(pending.promise);
    vi.spyOn(api, "getPr").mockResolvedValue(null);
    vi.spyOn(api, "listSubmodules").mockResolvedValue([]);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    expect(document.querySelectorAll(".vcs-list--skeleton .vcs-row--skeleton")).toHaveLength(6);
    expect(screen.queryByText("Loading commits…")).toBeNull();
    expect(document.querySelector(".vcs-sidebar__level--list .rail-header__count")).toBeNull();
    await act(async () => {
      pending.resolve(makeCommits(2));
      await pending.promise;
    });
    await waitFor(() => expect(rows()).toHaveLength(2));
  });

  it("warm reopen: the cached rows paint synchronously on remount, then the list revalidates", async () => {
    const { api, listCommits } = apiFor({ "wt-1": makeCommits(5) });
    const first = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(5));
    first.unmount();
    listCommits.mockClear();
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    expect(rows()).toHaveLength(5);
    expect(document.querySelector(".vcs-list--skeleton")).toBeNull();
    await waitFor(() => expect(listCommits).toHaveBeenCalledTimes(1));
  });

  it("the PR slot renders the PR banner when getPr resolves, and the list never waits for it", async () => {
    const pendingPr = deferred<PrInfo | null>();
    const { api } = apiFor({ "wt-1": makeCommits(3) });
    vi.spyOn(api, "getPr").mockReturnValue(pendingPr.promise);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(document.querySelector(".vcs-pr")).toBeNull();
    await act(async () => {
      pendingPr.resolve({ number: 7, title: "Tools pane", url: "https://example.com/pr/7", state: "open", draft: false, merged: false, author: "gb" } as PrInfo);
      await pendingPr.promise;
    });
    await waitFor(() => expect(document.querySelector(".vcs-pr")).toHaveTextContent("Tools pane"));
  });

  it("project scope: the commit list shows every commit (no since-main dropdown) and never asks for a PR", async () => {
    const { api, listCommits, getPr } = apiFor({ "proj-1": makeCommits(4, { isOnBranch: (i) => i < 1 }) });
    render(<VcsPanel api={api} worktreeId="proj-1" scope="project" />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(listCommits).toHaveBeenCalledWith("proj-1", 51, "project", undefined, "base");
    expect(screen.queryByRole("button", { name: "Commit range" })).toBeNull();
    expect(getPr).not.toHaveBeenCalled();
  });

  it("submodules: a non-empty list renders a Submodules section, an empty one renders nothing", async () => {
    const sub: SubmoduleInfo = { path: "vendor/x", status: "clean", shortSha: "abc1234", subject: "init", sha: "abc1234" } as unknown as SubmoduleInfo;
    const withSub = apiFor({ "wt-1": makeCommits(2) }, { submodules: [sub] });
    const { unmount } = render(<VcsPanel api={withSub.api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Submodules");
    unmount();
    const none = apiFor({ "wt-1": makeCommits(2) }, { submodules: [] });
    render(<VcsPanel api={none.api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.queryByText("Submodules")).toBeNull();
  });

  it("submodule commit lists are lazy: nothing is fetched until a submodule row is expanded", async () => {
    const sub = { path: "vendor/x", status: "clean", shortSha: "abc1234", subject: "init", sha: "abc1234" } as unknown as SubmoduleInfo;
    const { api, listCommits } = apiFor({ "wt-1": makeCommits(2) }, { submodules: [sub] });
    const { container } = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Submodules");
    expect(listCommits.mock.calls.some((c) => c[3] === "vendor/x")).toBe(false);
    fireEvent.click(container.querySelector<HTMLElement>(".vcs-submodules__toggle")!);
    await waitFor(() => expect(listCommits.mock.calls.some((c) => c[3] === "vendor/x")).toBe(true));
  });
});

describe("VcsPanel — docked two-level sidebar", () => {
  /** The docked sidebar's own DOM: the tab, the strip and the tree also show file names, so scope every lookup. */
  const sidebar = () => document.querySelector<HTMLElement>(".vcs-sidebar") ?? document.body;
  /** Both levels stay mounted: subject text appears in the row AND the detail, so scope to the one you mean. */
  const detailLevel = () => document.querySelector<HTMLElement>(".vcs-sidebar__level--commit") as HTMLElement;
  const SHA = "a".repeat(40);
  const SHA2 = "b".repeat(40);
  const commitsWithShas = (): CommitLogEntry[] => {
    const base = makeCommits(4, { isOnBranch: () => true });
    return base.map((c, i) => ({ ...c, sha: i === 0 ? SHA : i === 1 ? SHA2 : c.sha, subject: i === 0 ? "first commit" : c.subject }));
  };

  it("10.T1 — picking a commit docks the list as the sidebar; its changed files come from GET /changed-paths with scope=commit and the sha, and a file's diff uses that sha", async () => {
    const { api, listChangedPaths, getDiff } = apiFor({ "wt-1": commitsWithShas() });
    listChangedPaths.mockResolvedValue([{ path: "src/App.tsx", status: "M" }]);
    const user = userEvent.setup();
    const { container } = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    await user.click(screen.getByTitle("first commit"));
    await waitFor(() => expect(listChangedPaths).toHaveBeenCalledWith("wt-1", "commit", SHA, "worktree", undefined));
    expect(container.querySelector(".vcs-sidebar")).toBeInTheDocument();
    await waitFor(() => expect(within(sidebar()).getByText("App.tsx")).toBeInTheDocument());
    await user.click(within(sidebar()).getByText("App.tsx"));
    await waitFor(() => expect(getDiff).toHaveBeenCalledWith("wt-1", "src/App.tsx", "commit", SHA, "worktree", undefined));
  });

  it("the sidebar detail shows subject, author, the short sha and totals; the sha click copies the full sha", async () => {
    const { api } = apiFor({ "wt-1": commitsWithShas() });
    selectCommit("wt-1", SHA);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(detailLevel()).getByText("first commit")).toBeInTheDocument());
    expect(within(sidebar()).getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy full sha" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy full sha" }));
    expect(vi.mocked(copyText)).toHaveBeenCalledWith(SHA);
  });

  it("'‹ Commits' goes up one level: the compact list stays docked, the open commit is marked, the diff stays", async () => {
    const { api } = apiFor({ "wt-1": commitsWithShas() });
    selectCommit("wt-1", SHA);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(detailLevel()).getByText("first commit")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /^Commits/ }));
    await waitFor(() => expect(document.querySelector(".vcs-row--active")).toBeTruthy());
    expect(document.querySelector(".vcs-row--active button")).toHaveAttribute("aria-current", "true");
    expect(document.querySelector(".vcs-row--active")).toHaveTextContent("first commit");
    expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]?.sha).toBe(SHA);
  });

  it("Esc in the files list goes up one level", async () => {
    const { api, listChangedPaths } = apiFor({ "wt-1": commitsWithShas() });
    listChangedPaths.mockResolvedValue([{ path: "src/App.tsx", status: "M" }]);
    selectCommit("wt-1", SHA);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(sidebar()).getByText("App.tsx")).toBeInTheDocument());
    fireEvent.keyDown(within(sidebar()).getByText("App.tsx"), { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".vcs-row--active")).toBeTruthy());
  });

  it("Esc in the files list moves focus to the active row so a second Esc clears the selection", async () => {
    const { api, listChangedPaths } = apiFor({ "wt-1": commitsWithShas() });
    listChangedPaths.mockResolvedValue([{ path: "src/App.tsx", status: "M" }]);
    selectCommit("wt-1", SHA);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(sidebar()).getByText("App.tsx")).toBeInTheDocument());
    fireEvent.keyDown(within(sidebar()).getByText("App.tsx"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toHaveAttribute("aria-current", "true"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]?.sha ?? null).toBeNull());
  });

  it("older / newer step through the list order, disable at the ends, and ] / [ do the same", async () => {
    const { api } = apiFor({ "wt-1": commitsWithShas() });
    selectCommit("wt-1", SHA2);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(detailLevel()).getByText("commit #1")).toBeInTheDocument());
    const older = screen.getByRole("button", { name: "Older commit" });
    const newer = screen.getByRole("button", { name: "Newer commit" });
    expect(newer).not.toHaveAttribute("aria-disabled");
    expect(older).not.toHaveAttribute("aria-disabled");
    fireEvent.click(newer);
    await waitFor(() => expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]?.sha).toBe(SHA));
    expect(screen.getByRole("button", { name: "Newer commit" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(document.querySelector(".vcs-commit-detail")!, { key: "]" });
    await waitFor(() => expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]?.sha).toBe(SHA2));
    fireEvent.keyDown(document.querySelector(".vcs-commit-detail")!, { key: "[" });
    await waitFor(() => expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]?.sha).toBe(SHA));
  });

  it("a second visit to the same commit does not refetch its changed files (per-sha cache)", async () => {
    const { api, listChangedPaths } = apiFor({ "wt-1": commitsWithShas() });
    listChangedPaths.mockResolvedValue([{ path: "src/App.tsx", status: "M" }]);
    selectCommit("wt-1", SHA);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(sidebar()).getByText("App.tsx")).toBeInTheDocument());
    selectCommit("wt-1", SHA2);
    await waitFor(() => expect(listChangedPaths).toHaveBeenCalledTimes(2));
    selectCommit("wt-1", SHA);
    await waitFor(() => expect(within(sidebar()).getByText("App.tsx")).toBeInTheDocument());
    expect(listChangedPaths).toHaveBeenCalledTimes(2);
  });

  it("toggling the sidebar (VCS rail icon) keeps the diff preview column mounted", async () => {
    const { api, listChangedPaths } = apiFor({ "wt-1": commitsWithShas() });
    listChangedPaths.mockResolvedValue([{ path: "src/App.tsx", status: "M" }]);
    selectCommit("wt-1", SHA);
    const { container } = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(sidebar()).getByText("App.tsx")).toBeInTheDocument());
    const preview = container.querySelector(".preview-pane");
    useWorkspaceStore.setState({ vcsSidebarVisibleByWorktree: { "wt-1": false } });
    useWorkspaceStore.setState({ vcsSidebarVisibleByWorktree: { "wt-1": true } });
    expect(container.querySelector(".preview-pane")).toBe(preview);
  });

  it("the commit's files list shows inside the sidebar header 'Files N' count", async () => {
    const { api, listChangedPaths } = apiFor({ "wt-1": commitsWithShas() });
    listChangedPaths.mockResolvedValue([
      { path: "src/App.tsx", status: "M" },
      { path: "src/B.tsx", status: "A" },
    ]);
    selectCommit("wt-1", SHA);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(sidebar()).getByText("src/B.tsx".split("/").pop()!)).toBeInTheDocument());
    const head = document.querySelector(".vcs-commit-detail__files-head")!;
    expect(head).toHaveTextContent("Files");
    expect(head.querySelector(".vcs-commit-detail__count")).toHaveTextContent("2");
  });

  it("hiding then re-showing the dock with a commit open re-focuses the sidebar", async () => {
    const { api, listChangedPaths } = apiFor({ "wt-1": commitsWithShas() });
    listChangedPaths.mockResolvedValue([{ path: "src/App.tsx", status: "M" }]);
    selectCommit("wt-1", SHA);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(within(sidebar()).getByText("App.tsx")).toBeInTheDocument());
    await waitFor(() => expect(sidebar().contains(document.activeElement)).toBe(true));
    act(() => useWorkspaceStore.setState({ vcsSidebarVisibleByWorktree: { "wt-1": false } }));
    (document.activeElement as HTMLElement | null)?.blur();
    act(() => useWorkspaceStore.setState({ vcsSidebarVisibleByWorktree: { "wt-1": true } }));
    await waitFor(() => expect(sidebar().contains(document.activeElement)).toBe(true));
  });
});

/** `listCommits` that also answers per submodule: pools keyed `wt` or `wt:path`. */
function withSubPools(
  listCommits: ReturnType<typeof apiFor>["listCommits"],
  pools: Record<string, CommitLogEntry[]>,
) {
  listCommits.mockImplementation((async (wt: string, limit = 200, _scope?: string, sub?: string) =>
    (pools[sub ? `${wt}:${sub}` : wt] ?? []).slice(0, limit)) as unknown as ApiInstance["listCommits"]);
}

function subInfo(over: Partial<SubmoduleInfo> = {}): SubmoduleInfo {
  return {
    path: "vendor/x",
    sha: "c".repeat(40),
    shortSha: "ccccccc",
    branch: null,
    subject: "init",
    status: "clean",
    headBranch: "main",
    recorded: true,
    dirty: 0,
    base: { kind: "ahead", ahead: 2, pin: "p".repeat(40) },
    ...over,
  };
}

describe("VcsPanel — always-docked shell", () => {
  const SUB_SHA = "d".repeat(40);
  const SUB_OLD = "e".repeat(40);
  const MAIN_SHA = "a".repeat(40);
  const subCommits = (): CommitLogEntry[] =>
    makeCommits(3, { isOnBranch: (i) => i < 2 }).map((c, i) => ({
      ...c,
      sha: i === 0 ? SUB_SHA : i === 1 ? "f".repeat(40) : SUB_OLD,
      subject: `sub commit ${i}`,
    }));
  const mainCommits = () => makeCommits(3).map((c, i) => (i === 0 ? { ...c, sha: MAIN_SHA, subject: "main commit" } : c));
  const sidebar = () => document.querySelector<HTMLElement>(".vcs-sidebar") as HTMLElement;
  const dockOf = (c: HTMLElement) => c.querySelector(".files-left-pane-overlay") as HTMLElement;

  it("dock hidden + nothing open: the empty state says so, Show commits sets the one visibility flag", async () => {
    useWorkspaceStore.setState({ vcsSidebarVisibleByWorktree: { "wt-1": false } });
    const { api } = apiFor({ "wt-1": makeCommits(2) });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    expect(screen.getByText("The commit list is hidden.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show commits" }));
    expect(useWorkspaceStore.getState().vcsSidebarVisibleByWorktree["wt-1"]).toBe(true);
    await screen.findByText("Choose one from the commit list.");
    expect(screen.queryByRole("button", { name: "Show commits" })).toBeNull();
  });

  it("the dock (and the whole layout) is the same DOM node before and after the first commit opens", async () => {
    const { api } = apiFor({ "wt-1": mainCommits() });
    const { container } = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    const layout = container.querySelector(".files-panel");
    const dock = dockOf(container);
    const side = sidebar();
    fireEvent.click(screen.getByTitle("main commit"));
    await waitFor(() => expect(container.querySelector(".vcs-commit-detail")).not.toBeNull());
    expect(container.querySelector(".files-panel")).toBe(layout);
    expect(dockOf(container)).toBe(dock);
    expect(sidebar()).toBe(side);
    expect(container.querySelector(".vcs-empty")).toBeNull();
  });

  it("the dock shows the first row focused when nothing is open", async () => {
    const { api } = apiFor({ "wt-1": mainCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector(".vcs-row__btn")));
  });

  it("the dock does not steal focus from an element outside the tool panel (e.g. the terminal)", async () => {
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    outside.focus();
    const { api } = apiFor({ "wt-1": mainCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 50));
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("dock hidden + nothing open: Show commits takes focus", async () => {
    useWorkspaceStore.setState({ vcsSidebarVisibleByWorktree: { "wt-1": false } });
    const { api } = apiFor({ "wt-1": mainCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show commits" })));
  });

  it("submodules follow the commits in the dock's scroll at the list level, and a single fetch owns the list", async () => {
    const { api, listSubmodules } = apiFor({ "wt-1": mainCommits() }, { submodules: [subInfo()] });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Submodules");
    const body = document.querySelector(".vcs-list-pane__body") as HTMLElement;
    expect(body.lastElementChild).toHaveClass("vcs-submodules");
    expect(body.querySelector(".vcs-list")!.compareDocumentPosition(body.querySelector(".vcs-submodules")!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(listSubmodules).toHaveBeenCalledTimes(1);
  });

  it("a failed submodule list shows a Retry line (not 'no submodules') and Retry refetches", async () => {
    const { api, listSubmodules } = apiFor({ "wt-1": mainCommits() });
    listSubmodules.mockRejectedValueOnce(new Error("boom"));
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Couldn’t list submodules");
    listSubmodules.mockResolvedValueOnce([subInfo()]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(document.querySelector(".vcs-submodules__row")).not.toBeNull());
  });

  it("submodules stay visible after opening a commit and pressing ‹ Commits, and the expanded row keeps its state", async () => {
    const { api, listCommits } = apiFor({ "wt-1": mainCommits() }, { submodules: [subInfo()] });
    withSubPools(listCommits, { "wt-1": mainCommits(), "wt-1:vendor/x": subCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Submodules");
    fireEvent.click(document.querySelector<HTMLElement>(".vcs-submodules__toggle")!);
    await screen.findByTitle("sub commit 0");
    const subFetches = () => listCommits.mock.calls.filter((c) => c[3] === "vendor/x").length;
    const before = subFetches();

    fireEvent.click(screen.getByTitle("main commit"));
    await waitFor(() => expect(document.querySelector(".vcs-commit-detail")).not.toBeNull());
    expect(document.querySelector(".vcs-sidebar__level--list")).toHaveAttribute("inert"); // the commit level shows details only (the list stays mounted, inert)
    fireEvent.click(screen.getByRole("button", { name: /^Commits/ }));
    await screen.findByText("Submodules");
    expect(document.querySelector(".vcs-submodules__row--expanded")).not.toBeNull();
    expect(screen.getByTitle("sub commit 0")).toBeInTheDocument();
    expect(subFetches()).toBe(before); // nothing refetched: the expansion state lived in VcsPanel
  });

  it("opening a submodule commit then Back leaves its row expanded and marked; Esc at list level clears the selection", async () => {
    const { api, listCommits, listChangedPaths } = apiFor({ "wt-1": mainCommits() }, { submodules: [subInfo()] });
    withSubPools(listCommits, { "wt-1": mainCommits(), "wt-1:vendor/x": subCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Submodules");
    fireEvent.click(document.querySelector<HTMLElement>(".vcs-submodules__toggle")!);
    fireEvent.click(await screen.findByTitle("sub commit 0"));
    await waitFor(() => expect(listChangedPaths).toHaveBeenCalledWith("wt-1", "commit", SUB_SHA, "worktree", "vendor/x"));
    expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]).toEqual({ sha: SUB_SHA, submodule: "vendor/x" });
    expect(document.querySelector(".vcs-commit-detail__chip")).toHaveTextContent("vendor/x");

    fireEvent.click(screen.getByRole("button", { name: /^Commits/ }));
    await screen.findByText("Submodules");
    const toggle = document.querySelector<HTMLElement>(".vcs-submodules__toggle")!;
    expect(toggle).toHaveAttribute("aria-current", "true");
    expect(toggle.closest("li")).toHaveClass("vcs-submodules__row--expanded");
    expect(document.querySelector(".vcs-row--active")).toHaveTextContent("sub commit 0");

    fireEvent.keyDown(toggle, { key: "Escape" });
    await waitFor(() => expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]).toBeNull());
    await screen.findByText("Pick a commit");
    expect(document.querySelector(".vcs-commit-detail")).toBeNull();
  });

  it("Back from a submodule commit focuses and scrolls to the active commit row, not the submodule toggle", async () => {
    const { api, listCommits } = apiFor({ "wt-1": mainCommits() }, { submodules: [subInfo()] });
    withSubPools(listCommits, { "wt-1": mainCommits(), "wt-1:vendor/x": subCommits() });
    const scrolled: Element[] = [];
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
      await screen.findByText("Submodules");
      fireEvent.click(document.querySelector<HTMLElement>(".vcs-submodules__toggle")!);
      fireEvent.click(await screen.findByTitle("sub commit 0"));
      await waitFor(() => expect(document.querySelector(".vcs-commit-detail__chip")).toBeTruthy());
      scrolled.length = 0;
      fireEvent.click(screen.getByRole("button", { name: /^Commits/ }));
      await waitFor(() => expect(document.activeElement).toHaveClass("vcs-row__btn"));
      expect(document.activeElement).toHaveAttribute("aria-current", "true");
      expect(document.activeElement).toHaveTextContent("sub commit 0");
      await waitFor(() => expect(scrolled.some((el) => el.classList.contains("vcs-row__btn"))).toBe(true));
      expect(scrolled.some((el) => el.classList.contains("vcs-submodules__toggle"))).toBe(false);
    } finally {
      Element.prototype.scrollIntoView = orig;
    }
  });

  it("Esc with nothing open is left alone (the tools pane's own Esc ladder still sees it)", async () => {
    const { api } = apiFor({ "wt-1": mainCommits() });
    const outer = vi.fn();
    render(
      <div onKeyDown={outer}>
        <VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />
      </div>,
    );
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.keyDown(document.querySelector(".vcs-row__btn")!, { key: "Escape" });
    expect(outer).toHaveBeenCalled();
  });

  it("a reload with a submodule commit open auto-expands that submodule's row", async () => {
    selectCommit("wt-1", SUB_SHA, "vendor/x");
    const { api, listCommits } = apiFor({ "wt-1": mainCommits() }, { submodules: [subInfo()] });
    withSubPools(listCommits, { "wt-1": mainCommits(), "wt-1:vendor/x": subCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Commit " + SUB_SHA.slice(0, 7)).catch(() => undefined);
    fireEvent.click(await screen.findByRole("button", { name: /^Commits/ }));
    await screen.findByText("Submodules");
    await waitFor(() => expect(document.querySelector(".vcs-submodules__row--expanded")).not.toBeNull());
    await waitFor(() => expect(document.querySelector(".vcs-row--active")).toHaveTextContent("sub commit 0"));
  });

  it("a submodule commit whose base pin is missing: older/newer are disabled (not just titled) with the reason", async () => {
    selectCommit("wt-1", SUB_SHA, "vendor/x");
    const missing = subInfo({ base: { kind: "missing", pin: "9".repeat(40) } });
    const { api, listCommits } = apiFor({ "wt-1": mainCommits() }, { submodules: [missing] });
    // The submodule's own log is cached and steppable; only the missing pin stops the stepping.
    withSubPools(listCommits, { "wt-1": mainCommits(), "wt-1:vendor/x": makeCommits(4).map((c, i) => ({ ...c, sha: i === 1 ? SUB_SHA : c.sha })) });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Submodules").catch(() => undefined);
    await waitFor(() => expect(screen.getByRole("button", { name: "Older commit" })).toHaveAttribute("aria-disabled", "true"));
    expect(screen.getByRole("button", { name: "Older commit" })).toHaveAttribute("title", "main's pin missing: range unknown");
    expect(screen.getByRole("button", { name: "Newer commit" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(document.querySelector(".vcs-commit-detail")!, { key: "]" });
    expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]?.sha).toBe(SUB_SHA);
  });

  it("a submodule commit with a resolvable base pin steps through its log as usual", async () => {
    selectCommit("wt-1", SUB_SHA, "vendor/x");
    const { api, listCommits } = apiFor({ "wt-1": mainCommits() }, { submodules: [subInfo()] });
    withSubPools(listCommits, { "wt-1": mainCommits(), "wt-1:vendor/x": subCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Older commit" })).not.toHaveAttribute("aria-disabled"));
    expect(screen.getByRole("button", { name: "Older commit" })).toHaveAttribute("title", "Older commit ( ] )");
    fireEvent.click(screen.getByRole("button", { name: "Older commit" }));
    await waitFor(() =>
      expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]).toEqual({
        sha: "f".repeat(40),
        submodule: "vendor/x",
      }),
    );
  });

  it("the shared since-main toggle flips the submodule list: since main drops the pre-base commits, all history shows the divider", async () => {
    const { api, listCommits } = apiFor({ "wt-1": mainCommits() }, { submodules: [subInfo()] });
    withSubPools(listCommits, { "wt-1": mainCommits(), "wt-1:vendor/x": subCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Submodules");
    fireEvent.click(document.querySelector<HTMLElement>(".vcs-submodules__toggle")!);
    await screen.findByTitle("sub commit 0");
    expect(screen.queryByTitle("sub commit 2")).toBeNull();
    expect(document.querySelector(".vcs-submodules .vcs-list__divider")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Commit range" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "all history" }));
    await screen.findByTitle("sub commit 2");
    expect(document.querySelector(".vcs-submodules .vcs-list__divider")).toHaveTextContent("from main");
  });

  it("the commit list's Refresh now also refetches the submodule list and the expanded rows", async () => {
    const { api, listCommits, listSubmodules } = apiFor({ "wt-1": mainCommits() }, { submodules: [subInfo()] });
    withSubPools(listCommits, { "wt-1": mainCommits(), "wt-1:vendor/x": subCommits() });
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await screen.findByText("Submodules");
    fireEvent.click(document.querySelector<HTMLElement>(".vcs-submodules__toggle")!);
    await screen.findByTitle("sub commit 0");
    const subCalls = () => listCommits.mock.calls.filter((c) => c[3] === "vendor/x").length;
    const listBefore = listSubmodules.mock.calls.length;
    const logsBefore = subCalls();
    fireEvent.click(screen.getByRole("button", { name: "View options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh now" }));
    await waitFor(() => expect(listSubmodules.mock.calls.length).toBeGreaterThan(listBefore));
    await waitFor(() => expect(subCalls()).toBeGreaterThan(logsBefore));
  });
});

describe("VcsPanel — sidebar levels (stage)", () => {
  const SHA = "a".repeat(40);
  const SHA2 = "b".repeat(40);
  const withShas = (): CommitLogEntry[] =>
    makeCommits(4, { isOnBranch: () => true }).map((c, i) => ({ ...c, sha: i === 0 ? SHA : i === 1 ? SHA2 : c.sha }));
  const stage = () => document.querySelector<HTMLElement>(".vcs-sidebar__stage") as HTMLElement;
  const live = () => document.querySelector<HTMLElement>(".vcs-sidebar .vcs-sr-only[role='status']") as HTMLElement;

  it("opening a commit flips data-level without remounting the dock or the list; Back flips it back; the live line speaks only after a user action", async () => {
    const { api } = apiFor({ "wt-1": withShas() });
    const user = userEvent.setup();
    const { container } = render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    const dock = container.querySelector(".files-left-pane-overlay");
    const list = document.querySelector(".vcs-sidebar__level--list");
    const commitWrap = document.querySelector(".vcs-sidebar__level--commit");
    expect(stage().dataset.level).toBe("list");
    expect(live().textContent).toBe("");
    await user.click(screen.getByTitle("commit #1"));
    await waitFor(() => expect(stage().dataset.level).toBe("commit"));
    expect(container.querySelector(".files-left-pane-overlay")).toBe(dock);
    expect(document.querySelector(".vcs-sidebar__level--list")).toBe(list);
    expect(document.querySelector(".vcs-sidebar__level--commit")).toBe(commitWrap);
    expect(list).toHaveAttribute("inert");
    expect(commitWrap).not.toHaveAttribute("inert");
    await waitFor(() => expect(live().textContent).toMatch(/^Commit \d+ of \d+: /));
    fireEvent.click(screen.getByRole("button", { name: /^Commits/ }));
    expect(stage().dataset.level).toBe("list");
    expect(live().textContent).toBe("");
  });

  it("opening focuses inside the commit level (never the inert list); Back focuses the open commit's row", async () => {
    const { api, listChangedPaths } = apiFor({ "wt-1": withShas() });
    listChangedPaths.mockResolvedValue([{ path: "src/App.tsx", status: "M" }]);
    const user = userEvent.setup();
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    await user.click(screen.getByTitle("commit #1"));
    await waitFor(() => expect(document.activeElement?.closest(".vcs-sidebar__level--commit")).not.toBeNull());
    expect(document.activeElement?.closest(".vcs-sidebar__level--list")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Commits/ }));
    await waitFor(() => expect(document.activeElement).toHaveAttribute("aria-current", "true"));
    expect(document.activeElement?.closest(".vcs-sidebar__level--list")).not.toBeNull();
  });

  it("a persisted selection on first mount does not announce, and stepping keeps focus put and bumps the step counter", async () => {
    const { api } = apiFor({ "wt-1": withShas() });
    useWorkspaceStore.getState().setVcsSelectedCommit("wt-1", SHA2);
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Older commit" })).toBeInTheDocument());
    expect(live().textContent).toBe("");
    const newer = screen.getByRole("button", { name: "Newer commit" });
    newer.focus();
    fireEvent.click(newer);
    await waitFor(() => expect(useWorkspaceStore.getState().vcsSelectedCommitByWorktree["wt-1"]?.sha).toBe(SHA));
    expect(stage().dataset.level).toBe("commit");
    expect(stage().dataset.tick).toBe("0");
    expect(stage().dataset.step).toBe("newer");
    await waitFor(() => expect(live().textContent).toMatch(/^Commit 1 of \d+: /));
  });

  it("the stage is not remounted on the first open", async () => {
    const { api } = apiFor({ "wt-1": withShas() });
    const user = userEvent.setup();
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    const before = stage();
    await user.click(screen.getByTitle("commit #1"));
    await waitFor(() => expect(stage().dataset.level).toBe("commit"));
    expect(stage()).toBe(before);
  });
});

describe("VcsPanel — commit range against the default branch", () => {
  const stacked = (baseBranch: string) =>
    useServerStore.setState({
      projects: [{ id: "p", defaultBranch: "main" } as Project],
      worktrees: [{ id: "wt-1", projectId: "p", baseBranch } as Worktree],
    });
  const trigger = () => screen.getByRole("button", { name: "Commit range" });
  const entries = () => screen.getAllByRole("menuitemradio").map((el) => el.textContent);

  afterEach(() => useServerStore.setState({ projects: [], worktrees: [] }));

  it("offers no default entry when the base branch is the default", async () => {
    stacked("main");
    const { api } = apiFor({ "wt-1": makeCommits(2) });
    const user = userEvent.setup();
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="main" />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    await user.click(trigger());
    expect(entries()).toEqual(["since main", "all history"]);
  });

  it("'since main' sends the default base for commits and submodules; switching back does not", async () => {
    stacked("feature-a");
    const { api, listCommits, listSubmodules } = apiFor({ "wt-1": makeCommits(2) });
    const user = userEvent.setup();
    render(<VcsPanel api={api} worktreeId="wt-1" baseBranch="feature-a" />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    await user.click(trigger());
    expect(entries()).toEqual(["since feature-a", "since main", "all history"]);

    await user.click(screen.getByRole("menuitemradio", { name: "since main" }));
    await waitFor(() =>
      expect(listCommits).toHaveBeenLastCalledWith("wt-1", 51, "worktree", undefined, "default"),
    );
    expect(listSubmodules).toHaveBeenLastCalledWith("wt-1", "worktree", "default");
    expect(trigger()).toHaveTextContent("since main");

    await user.click(trigger());
    await user.click(screen.getByRole("menuitemradio", { name: "since feature-a" }));
    await waitFor(() =>
      expect(listCommits).toHaveBeenLastCalledWith("wt-1", 51, "worktree", undefined, "base"),
    );
    expect(listSubmodules).toHaveBeenLastCalledWith("wt-1", "worktree", "base");
  });

  /** `feature-a` stacked on main, with 60 commits of which the first 50 are the branch's own. */
  async function renderStacked() {
    stacked("feature-a");
    const spies = apiFor({ "wt-1": makeCommits(60, { isOnBranch: (i) => i < 50 }) });
    const user = userEvent.setup();
    render(<VcsPanel api={spies.api} worktreeId="wt-1" baseBranch="feature-a" />);
    await waitFor(() => expect(rows()).toHaveLength(50));
    const pick = async (name: string) => {
      await user.click(trigger());
      await user.click(screen.getByRole("menuitemradio", { name }));
    };
    return { ...spies, pick };
  }
  const divider = () => document.querySelector(".vcs-list__divider");

  it("'all history' after 'since main' keeps the default compare base", async () => {
    const { listCommits, listSubmodules, pick } = await renderStacked();
    await pick("since main");
    await waitFor(() => expect(listSubmodules).toHaveBeenLastCalledWith("wt-1", "worktree", "default"));
    await waitFor(() => expect(rows()).toHaveLength(50));
    listCommits.mockClear();
    listSubmodules.mockClear();

    await pick("all history");
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await waitFor(() => expect(rows()).toHaveLength(60));
    expect(divider()).toHaveTextContent("from main");
    expect((listCommits.mock.calls as unknown[][]).every((c) => c[4] === "default")).toBe(true);
    expect((listSubmodules.mock.calls as unknown[][]).every((c) => c[2] === "default")).toBe(true);
  });

  it("'Load 50 more' under 'since main' that switches to 'all history' shows the loaded page", async () => {
    const { listCommits, pick } = await renderStacked();
    await pick("since main");
    await waitFor(() => expect(listCommits).toHaveBeenLastCalledWith("wt-1", 51, "worktree", undefined, "default"));
    await waitFor(() => expect(rows()).toHaveLength(50));
    listCommits.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await waitFor(() => expect(trigger()).toHaveTextContent("all history"));
    expect(rows()).toHaveLength(60);
    expect(divider()).toHaveTextContent("from main");
    expect((listCommits.mock.calls as unknown[][]).every((c) => c[4] === "default")).toBe(true);
  });

  it("'all history' after 'since <base>' carries no compare base", async () => {
    const { listCommits, listSubmodules, pick } = await renderStacked();
    await pick("since main");
    await waitFor(() => expect(listSubmodules).toHaveBeenLastCalledWith("wt-1", "worktree", "default"));
    await pick("since feature-a");
    await waitFor(() => expect(listSubmodules).toHaveBeenLastCalledWith("wt-1", "worktree", "base"));
    await waitFor(() => expect(rows()).toHaveLength(50));
    listCommits.mockClear();
    listSubmodules.mockClear();

    await pick("all history");
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    await waitFor(() => expect(rows()).toHaveLength(60));
    expect(divider()).toHaveTextContent("from feature-a");
    expect(listCommits).toHaveBeenCalled();
    expect((listCommits.mock.calls as unknown[][]).every((c) => c[4] === "base")).toBe(true);
    expect((listSubmodules.mock.calls as unknown[][]).every((c) => c[2] === "base")).toBe(true);
  });
});
