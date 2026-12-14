import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CommitLogEntry, SubmoduleInfo } from "@/api/types";
import type { SubmoduleCommitState } from "@/hooks/useSubmoduleCommits";
import { VcsSubmodules, type VcsSubmodulesProps } from "./VcsSubmodules";

const PIN = "a".repeat(40);
const sub = (over: Partial<SubmoduleInfo> = {}): SubmoduleInfo => ({
  path: "vendor/deep/widget",
  sha: "b".repeat(40),
  shortSha: "bbbbbbb",
  branch: "main",
  subject: "s",
  status: "clean",
  headBranch: "feat",
  recorded: true,
  dirty: 0,
  base: { kind: "ahead", ahead: 3, pin: PIN },
  ...over,
});
const commit = (i: number, onBranch: boolean): CommitLogEntry => ({
  sha: `${i}`.padStart(40, "d"),
  shortSha: `d${i}`,
  authorName: "A",
  authorEmail: "a@x",
  date: new Date().toISOString(),
  subject: `commit ${i}`,
  body: "",
  insertions: 1,
  deletions: 0,
  hasBinaryChanges: false,
  isOnBranch: onBranch,
});
const state = (commits: CommitLogEntry[] | null, over: Partial<SubmoduleCommitState> = {}): SubmoduleCommitState => ({
  expanded: true,
  commits,
  pageLimit: 50,
  loading: false,
  error: null,
  loadMoreError: null,
  ...over,
});

function setup(over: Partial<VcsSubmodulesProps> = {}) {
  const props: VcsSubmodulesProps = {
    status: "ready",
    error: null,
    onRetry: vi.fn(),
    submodules: [sub()],
    states: {},
    onToggle: vi.fn(),
    onLoadMore: vi.fn(),
    onRetryCommits: vi.fn(),
    onOpenDiff: vi.fn(),
    ownCommitsOnly: true,
    isProject: false,
    compareBranch: "main",
    onSwitchToAllHistory: vi.fn(),
    ...over,
  };
  const r = render(<VcsSubmodules {...props} />);
  return { props, ...r };
}
const P = "vendor/deep/widget";

describe("VcsSubmodules", () => {
  it("shows a loading line, an error with Retry, and nothing for an empty ready list", () => {
    const { rerender, props, container } = setup({ status: "loading", submodules: [] });
    expect(screen.getByText("Loading submodules…")).toBeTruthy();
    rerender(<VcsSubmodules {...props} status="error" error="boom" submodules={[]} />);
    expect(screen.getByText("Couldn’t list submodules")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(props.onRetry).toHaveBeenCalled();
    rerender(<VcsSubmodules {...props} status="ready" submodules={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders the row lines: path, range, branch, sha, flags", () => {
    setup({ submodules: [sub({ recorded: false, recordedSha: "c".repeat(40), dirty: 2 })] });
    expect(screen.getByText("widget")).toBeTruthy();
    expect(screen.getByText("3 since main")).toBeTruthy();
    expect(screen.getByText("feat")).toBeTruthy();
    expect(screen.getByText("bbbbbbb")).toBeTruthy();
    expect(screen.getByText("pointer not recorded")).toBeTruthy();
    expect(screen.getByText("2 uncommitted")).toBeTruthy();
    expect(screen.getByTitle(P)).toBeTruthy();
    expect(document.querySelector(".vcs-submodules__path-head")).toBeTruthy();
  });

  it("toggles on click", () => {
    const { props } = setup();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(props.onToggle).toHaveBeenCalledWith(P);
  });

  it("since main: own commits only, no divider, empty text", () => {
    const { rerender, props } = setup({ states: { [P]: state([commit(1, true), commit(2, false)]) } });
    expect(screen.getByText("commit 1")).toBeTruthy();
    expect(screen.queryByText("commit 2")).toBeNull();
    expect(screen.queryByText("from main")).toBeNull();
    rerender(<VcsSubmodules {...props} states={{ [P]: state([commit(2, false)]) }} />);
    expect(screen.getByText("No commits since main")).toBeTruthy();
  });

  it("missing pin: reason + switch, no list", () => {
    const { props } = setup({
      submodules: [sub({ base: { kind: "missing", pin: PIN } })],
      states: { [P]: state([commit(1, true)]) },
    });
    expect(screen.getByText(/which this checkout does not have/)).toBeTruthy();
    expect(screen.queryByText("commit 1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Switch list to all history" }));
    expect(props.onSwitchToAllHistory).toHaveBeenCalled();
  });

  it("all history: divider before the first base commit, hides the range, Load more", () => {
    const many = [commit(1, true), commit(2, false), ...Array.from({ length: 50 }, (_, i) => commit(10 + i, false))];
    const { props } = setup({ ownCommitsOnly: false, states: { [P]: state(many) } });
    expect(screen.getByText("from main")).toBeTruthy();
    expect(screen.queryByText("3 since main")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load 50 more" }));
    expect(props.onLoadMore).toHaveBeenCalledWith(P);
  });

  it("since main: no Load more once a pre-base commit is in the fetched page; kept while every row is own", () => {
    const own = Array.from({ length: 51 }, (_, i) => commit(i + 1, true));
    const { rerender, props } = setup({ states: { [P]: state([...own.slice(0, 40), commit(90, false), ...own.slice(41)]) } });
    expect(screen.queryByRole("button", { name: "Load 50 more" })).toBeNull();
    rerender(<VcsSubmodules {...props} states={{ [P]: state(own) }} />);
    expect(screen.getByRole("button", { name: "Load 50 more" })).toBeTruthy();
  });

  it("all history with a missing pin shows no divider and no range text", () => {
    setup({
      ownCommitsOnly: false,
      submodules: [sub({ base: { kind: "missing", pin: PIN } })],
      states: { [P]: state([commit(1, true), commit(2, false)]) },
    });
    expect(screen.queryByText("from main")).toBeNull();
    expect(screen.queryByText(/pin missing/)).toBeNull();
    expect(screen.getByText("commit 2")).toBeTruthy();
  });

  it("uninitialized: no list, a copyable init line", () => {
    const writeText = vi.fn();
    Object.assign(navigator, { clipboard: { writeText } });
    setup({ submodules: [sub({ status: "uninitialized", base: null })], states: { [P]: state(null) } });
    expect(screen.getByText("Not initialized")).toBeTruthy();
    fireEvent.click(screen.getByTitle("Copy command"));
    expect(writeText).toHaveBeenCalledWith(`git submodule update --init -- ${P}`);
  });

  it("a commit error stays inside the row with Retry", () => {
    const { props } = setup({ states: { [P]: state(null, { error: "nope" }) } });
    expect(screen.getByText(/Couldn’t load commits: nope/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(props.onRetryCommits).toHaveBeenCalledWith(P);
  });

  it("marks the active path and the active commit", () => {
    const c = commit(1, true);
    setup({ activePath: P, activeSha: c.sha, states: { [P]: state([c]) } });
    expect(document.querySelector(".vcs-submodules__path--active")).toBeTruthy();
    expect(document.querySelector(".vcs-row--active")).toBeTruthy();
  });

  it("project scope: no range text, flags kept, full list", () => {
    setup({ isProject: true, submodules: [sub({ dirty: 1 })], states: { [P]: state([commit(1, true), commit(2, false)]) } });
    expect(screen.queryByText("3 since main")).toBeNull();
    expect(screen.getByText("1 uncommitted")).toBeTruthy();
    expect(screen.getByText("commit 2")).toBeTruthy();
  });

  it("chips: variant class per state, icon + text on every chip", () => {
    setup({ submodules: [sub({ recorded: false, recordedSha: "c".repeat(40), dirty: 2 })] });
    const range = screen.getByText("3 since main");
    expect(range.classList.contains("vcs-chip--chg")).toBe(true);
    expect(range.querySelector("svg")).not.toBeNull();
    for (const t of ["pointer not recorded", "2 uncommitted"]) {
      const f = screen.getByText(t);
      expect(f.classList.contains("vcs-chip--warn")).toBe(true);
      expect(f.querySelector("svg")).not.toBeNull();
    }
  });

  it("chips: missing pin is warn; same as main and not initialized are calm with icon + text", () => {
    const { rerender, props } = setup({ submodules: [sub({ base: { kind: "missing", pin: PIN } })] });
    expect(screen.getByText("main's pin missing").classList.contains("vcs-chip--warn")).toBe(true);
    rerender(<VcsSubmodules {...props} submodules={[sub({ base: { kind: "same", pin: PIN } })]} />);
    const same = screen.getByText("same as main");
    expect(same.classList.contains("vcs-chip--calm")).toBe(true);
    expect(same.querySelector("svg")).not.toBeNull();
    rerender(<VcsSubmodules {...props} submodules={[sub({ status: "uninitialized", base: null })]} />);
    const un = screen.getByText("not initialized");
    expect(un.classList.contains("vcs-chip--calm")).toBe(true);
    expect(un.querySelector("svg")).not.toBeNull();
  });

  it("the sticky header shows `· path` only while the active submodule is expanded", () => {
    const c = commit(1, true);
    const { rerender, props } = setup({ states: { [P]: state([c]) } });
    expect(document.querySelector(".vcs-submodules__hpath")).toBeNull();
    rerender(<VcsSubmodules {...props} activePath={P} activeSha={c.sha} />);
    expect(document.querySelector(".vcs-submodules__hpath")?.textContent).toContain(P);
    rerender(<VcsSubmodules {...props} activePath={P} activeSha={c.sha} states={{ [P]: state([c], { expanded: false }) }} />);
    expect(document.querySelector(".vcs-submodules__hpath")).toBeNull();
    expect(document.querySelector(".vcs-submodules__count")?.textContent).toBe("1");
  });
});
