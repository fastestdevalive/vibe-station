import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangedPathEntry, CommitLogEntry } from "@/api/types";
import { useDetailsStore } from "@/components/details/detailsStore";
import { copyText } from "@/lib/copyText";
import { VcsCommitDetail, type VcsCommitDetailProps } from "./VcsCommitDetail";

vi.mock("@/lib/copyText", () => ({ copyText: vi.fn(async () => true) }));

const SHA = "d".repeat(40);
const commit: CommitLogEntry = {
  sha: SHA,
  shortSha: "ddddddd",
  authorName: "Ada Lovelace",
  authorEmail: "ada@example.com",
  date: "2026-01-01T00:00:00Z",
  subject: "tidy the sidebar",
  body: "tidy the sidebar\n\nlonger body",
  insertions: 12,
  deletions: 4,
  hasBinaryChanges: false,
  isOnBranch: true,
};
const entries: ChangedPathEntry[] = [
  { path: "src/a.ts", status: "M" },
  { path: "src/b.ts", status: "A" },
];

const api = { statPath: vi.fn(async () => ({ path: "", absolutePath: "/repo/x", kind: "file" as const, size: 1, modifiedMs: 1, lineCount: 1, inRoot: true })) };

function props(over: Partial<VcsCommitDetailProps> = {}): VcsCommitDetailProps {
  return {
    api,
    scopeId: "wt1",
    scope: "worktree",
    commit,
    sha: SHA,
    entries,
    filesLoading: false,
    filesError: null,
    selectedPath: "src/a.ts",
    onSelectPath: vi.fn(),
    canOlder: true,
    canNewer: true,
    onOlder: vi.fn(),
    onNewer: vi.fn(),
    onUp: vi.fn(),
    ...over,
  };
}

describe("VcsCommitDetail", () => {
  beforeEach(() => {
    vi.mocked(copyText).mockClear();
  });

  it("older / newer buttons call their handlers and disable at the ends", () => {
    const p = props({ canOlder: false, canNewer: true });
    render(<VcsCommitDetail {...p} />);
    expect(screen.getByRole("button", { name: "Older commit" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: "Newer commit" }));
    expect(p.onNewer).toHaveBeenCalledTimes(1);
    expect(p.onOlder).not.toHaveBeenCalled();
  });

  it("a disabled end of the stepper stays focusable, ignores clicks and keeps its title", () => {
    const p = props({ canOlder: false, canNewer: false });
    render(<VcsCommitDetail {...p} />);
    for (const name of ["Older commit", "Newer commit"]) {
      const b = screen.getByRole("button", { name });
      expect(b).not.toBeDisabled();
      expect(b).toHaveAttribute("aria-disabled", "true");
      b.focus();
      expect(document.activeElement).toBe(b);
      fireEvent.click(b);
    }
    expect(p.onOlder).not.toHaveBeenCalled();
    expect(p.onNewer).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Older commit" })).toHaveAttribute("title", "No older commit");
  });

  it("the stepper lists newer first (up), then older (down)", () => {
    const { container } = render(<VcsCommitDetail {...props()} />);
    const names = [...container.querySelectorAll(".vcs-stepper button")].map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual(["Newer commit", "Older commit"]);
  });

  it("the back button still reads Commits and carries `n of N` when the position is known", () => {
    const { rerender } = render(<VcsCommitDetail {...props()} />);
    expect(screen.getByRole("button", { name: /Commits/ })).toBeInTheDocument();
    expect(document.querySelector(".vcs-commit-detail__pos")).toBeNull();
    rerender(<VcsCommitDetail {...props({ position: { n: 3, total: 12 } })} />);
    expect(screen.getByRole("button", { name: /Commits/ })).toHaveTextContent("3 of 12");
  });

  it("] steps older and [ steps newer, when enabled", () => {
    const p = props();
    const { container } = render(<VcsCommitDetail {...p} />);
    const root = container.querySelector(".vcs-commit-detail")!;
    fireEvent.keyDown(root, { key: "]" });
    expect(p.onOlder).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(root, { key: "[" });
    expect(p.onNewer).toHaveBeenCalledTimes(1);
  });

  it("] and [ do nothing at the ends", () => {
    const p = props({ canOlder: false, canNewer: false });
    const { container } = render(<VcsCommitDetail {...p} />);
    const root = container.querySelector(".vcs-commit-detail")!;
    fireEvent.keyDown(root, { key: "]" });
    fireEvent.keyDown(root, { key: "[" });
    expect(p.onOlder).not.toHaveBeenCalled();
    expect(p.onNewer).not.toHaveBeenCalled();
  });

  it("'‹ Commits' and Esc in the files list both go up one level", () => {
    const p = props();
    const { container } = render(<VcsCommitDetail {...p} />);
    fireEvent.click(screen.getByRole("button", { name: /Commits$/ }));
    expect(p.onUp).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(container.querySelector(".vcs-commit-detail__files")!, { key: "Escape" });
    expect(p.onUp).toHaveBeenCalledTimes(2);
  });

  it("Esc in the files list stops propagating so an ancestor Esc handler does not also fire", () => {
    const p = props();
    const outer = vi.fn();
    const { container } = render(
      <div onKeyDown={outer}>
        <VcsCommitDetail {...p} />
      </div>,
    );
    fireEvent.keyDown(container.querySelector(".vcs-commit-detail__files")!, { key: "Escape" });
    expect(p.onUp).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it("passes the submodule as the Details path prefix for its rows", () => {
    useDetailsStore.setState({ target: null });
    render(<VcsCommitDetail {...props({ submodule: "libs/sub", entries: [{ path: "README.md", status: "M" }] })} />);
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "README.md" }), { clientX: 1, clientY: 1 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Details" }));
    expect(useDetailsStore.getState().target).toMatchObject({ path: "libs/sub/README.md" });
  });

  it("the sha click copies the full sha", () => {
    render(<VcsCommitDetail {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy full sha" }));
    expect(copyText).toHaveBeenCalledWith(SHA);
  });

  it("shows the subject (with a title), author, totals and the file count; selecting a file calls onSelectPath", () => {
    const p = props();
    render(<VcsCommitDetail {...p} />);
    const subject = screen.getByText("tidy the sidebar", { selector: ".vcs-commit-detail__subject" });
    expect(subject).toHaveAttribute("title", "tidy the sidebar");
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("+12")).toBeInTheDocument();
    const head = document.querySelector(".vcs-commit-detail__files-head")!;
    expect(head).toHaveTextContent("Files");
    expect(head.querySelector(".vcs-commit-detail__count")).toHaveTextContent("2");
    fireEvent.click(screen.getByText("b.ts"));
    expect(p.onSelectPath).toHaveBeenCalledWith("src/b.ts");
  });

  it("a body that differs from the subject gets a chevron that expands in place under the meta line", () => {
    const { container } = render(<VcsCommitDetail {...props()} />);
    const chev = screen.getByRole("button", { name: "Show message" });
    expect(chev).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector(".vcs-commit-detail__message")).toBeNull();
    fireEvent.click(chev);
    expect(screen.getByRole("button", { name: "Hide message" })).toHaveAttribute("aria-expanded", "true");
    const pre = container.querySelector(".vcs-commit-detail__message")!;
    expect(pre.tagName).toBe("PRE");
    expect(pre).toHaveTextContent("longer body");
    // Under the meta line, inside the same block.
    const meta = container.querySelector(".vcs-commit-detail__meta")!;
    expect(meta.compareDocumentPosition(pre)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(screen.getByRole("button", { name: "Hide message" }));
    expect(container.querySelector(".vcs-commit-detail__message")).toBeNull();
  });

  it("the expanded message omits the subject line it repeats", () => {
    const { container } = render(
      <VcsCommitDetail {...props({ commit: { ...commit, subject: "tidy", body: "tidy\n\nreal body" } })} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Show message" }));
    expect(container.querySelector(".vcs-commit-detail__message")!.textContent).toBe("real body");
  });

  it("no chevron when the body is only the subject plus blank lines", () => {
    render(<VcsCommitDetail {...props({ commit: { ...commit, subject: "tidy", body: "tidy\n\n  \n" } })} />);
    expect(screen.queryByRole("button", { name: /message/i })).toBeNull();
  });

  it("no chevron when there is no body or the body equals the subject (nothing reserves its space)", () => {
    const { rerender } = render(<VcsCommitDetail {...props({ commit: { ...commit, body: "" } })} />);
    expect(screen.queryByRole("button", { name: /message/i })).toBeNull();
    rerender(<VcsCommitDetail {...props({ commit: { ...commit, body: commit.subject } })} />);
    expect(screen.queryByRole("button", { name: /message/i })).toBeNull();
    expect(document.querySelector(".vcs-commit-detail__chev")).toBeNull();
  });

  it("the expanded message stays open when the sha prop changes (older / newer)", () => {
    const next: CommitLogEntry = { ...commit, sha: "e".repeat(40), shortSha: "eeeeeee", subject: "next", body: "next\n\nmore text" };
    const { rerender, container } = render(<VcsCommitDetail {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "Show message" }));
    rerender(<VcsCommitDetail {...props({ commit: next, sha: next.sha })} />);
    expect(screen.getByRole("button", { name: "Hide message" })).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(".vcs-commit-detail__message")).toHaveTextContent("more text");
  });

  it("big totals keep their digits, grouped", () => {
    render(<VcsCommitDetail {...props({ commit: { ...commit, insertions: 4310, deletions: 12045 } })} />);
    expect(screen.getByText("+4,310")).toBeInTheDocument();
    expect(screen.getByText("−12,045")).toBeInTheDocument();
  });

  it("the sha button's title is the full sha (and the author, which the narrow dock hides)", () => {
    render(<VcsCommitDetail {...props()} />);
    const title = screen.getByRole("button", { name: "Copy full sha" }).getAttribute("title") ?? "";
    expect(title).toContain(SHA);
    expect(title).toContain("Ada Lovelace");
  });

  it("no cache entry: 'Commit <sha>' + 'Not in the loaded list', copyable, older/newer disabled with the reason", () => {
    const p = props({ commit: null });
    const { container } = render(<VcsCommitDetail {...p} />);
    expect(container.querySelector(".vcs-commit-detail__subject")).toHaveTextContent("Commit ddddddd");
    expect(screen.getByText("Not in the loaded list")).toBeInTheDocument();
    for (const name of ["Older commit", "Newer commit"]) {
      const b = screen.getByRole("button", { name });
      expect(b).toHaveAttribute("aria-disabled", "true");
      expect(b).not.toBeDisabled();
      expect(b).toHaveAttribute("title", "Not in the loaded list");
    }
    fireEvent.keyDown(container.querySelector(".vcs-commit-detail")!, { key: "]" });
    expect(p.onOlder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Copy full sha" }));
    expect(copyText).toHaveBeenCalledWith(SHA);
  });

  it("navDisabledReason disables older/newer even when the list could step, and is the buttons' title", () => {
    const p = props({ navDisabledReason: "main's pin missing: range unknown" });
    const { container } = render(<VcsCommitDetail {...p} />);
    for (const name of ["Older commit", "Newer commit"]) {
      const b = screen.getByRole("button", { name });
      expect(b).toHaveAttribute("aria-disabled", "true");
      expect(b).not.toBeDisabled();
      expect(b).toHaveAttribute("title", "main's pin missing: range unknown");
    }
    fireEvent.keyDown(container.querySelector(".vcs-commit-detail")!, { key: "[" });
    expect(p.onNewer).not.toHaveBeenCalled();
  });

  it("the files header shows a spinner in the count slot while loading, and no count on an error", () => {
    const { rerender } = render(<VcsCommitDetail {...props({ filesLoading: true, entries: [] })} />);
    const count = () => document.querySelector(".vcs-commit-detail__count")!;
    expect(count().querySelector(".vcs-panel__spin")).not.toBeNull();
    rerender(<VcsCommitDetail {...props({ filesLoading: false, filesError: "nope", entries: [] })} />);
    expect(count().querySelector(".vcs-panel__spin")).toBeNull();
    expect(count()).toHaveTextContent("");
  });

  it("a submodule commit carries the submodule path as a chip in the files header; a main commit has none", () => {
    const { rerender } = render(<VcsCommitDetail {...props({ submodule: "libs/sub" })} />);
    const chip = document.querySelector(".vcs-commit-detail__files-head .vcs-commit-detail__chip")!;
    expect(chip).toHaveTextContent("libs/sub");
    expect(chip).toHaveAttribute("title", "libs/sub");
    rerender(<VcsCommitDetail {...props()} />);
    expect(document.querySelector(".vcs-commit-detail__chip")).toBeNull();
  });

  it("only the file list scrolls: the header block and the files header are outside the scroller", () => {
    const { container } = render(<VcsCommitDetail {...props()} />);
    const files = container.querySelector(".vcs-commit-detail__files") as HTMLElement;
    expect(files.contains(container.querySelector(".vcs-commit-detail__block"))).toBe(false);
    expect(files.contains(container.querySelector(".vcs-commit-detail__files-head"))).toBe(false);
  });
});
