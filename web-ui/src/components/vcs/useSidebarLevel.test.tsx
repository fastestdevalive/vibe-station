import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSidebarLevel } from "./useSidebarLevel";

function mountDom() {
  const root = document.createElement("div");
  root.innerHTML = `
    <div class="vcs-sidebar__level vcs-sidebar__level--list">
      <button class="vcs-row__btn" id="first">a</button>
      <button class="vcs-row__btn" id="active" aria-current="true">b</button>
    </div>
    <div class="vcs-sidebar__level vcs-sidebar__level--commit">
      <button class="vcs-commit-detail__up" id="up">Commits</button>
    </div>`;
  document.body.appendChild(root);
  return root;
}
function addFileRow(root: HTMLElement) {
  const b = document.createElement("button");
  b.id = "file";
  b.tabIndex = 0;
  root.querySelector(".vcs-sidebar__level--commit")!.appendChild(b);
}

describe("useSidebarLevel", () => {
  let root: HTMLElement;
  let raf: FrameRequestCallback[];
  const flush = () => act(() => { const q = raf; raf = []; q.forEach((f) => f(0)); });
  beforeEach(() => {
    root = mountDom();
    raf = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => raf.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
  });
  afterEach(() => {
    root.remove();
    vi.unstubAllGlobals();
  });

  const setup = (init: { sha: string | null; resetKey?: string; visible?: boolean }) =>
    renderHook((p: { sha: string | null; resetKey: string; visible: boolean }) =>
      useSidebarLevel({
        sha: p.sha,
        sub: undefined,
        resetKey: p.resetKey,
        sidebarRef: { current: root },
        sidebarVisible: p.visible,
        hasRows: true,
        showCommitsRef: { current: null },
      }),
      { initialProps: { sha: init.sha, resetKey: init.resetKey ?? "wt|worktree", visible: init.visible ?? true } },
    );

  it("nothing open forces the list level; opening flips to commit and focuses the Back button while files load", () => {
    const h = setup({ sha: null });
    flush();
    expect(h.result.current.level).toBe("list");
    expect(document.activeElement).toBe(root.querySelector("#first"));
    act(() => h.result.current.openCommit());
    h.rerender({ sha: "abc", resetKey: "wt|worktree", visible: true });
    expect(h.result.current.level).toBe("commit");
    expect(h.result.current.announcing).toBe(true);
    flush();
    expect(document.activeElement).toBe(root.querySelector("#up"));
  });

  it("going in focuses the first file row when one exists", () => {
    addFileRow(root);
    const h = setup({ sha: null });
    flush();
    act(() => h.result.current.openCommit());
    h.rerender({ sha: "abc", resetKey: "wt|worktree", visible: true });
    flush();
    expect(document.activeElement).toBe(root.querySelector("#file"));
  });

  it("Back flips to list, focuses the active commit row and goes quiet", () => {
    const h = setup({ sha: "abc" });
    flush();
    act(() => h.result.current.up());
    expect(h.result.current.level).toBe("list");
    expect(h.result.current.announcing).toBe(false);
    flush();
    expect(document.activeElement).toBe(root.querySelector("#active"));
  });

  it("rapid open/back/open ends at the last level", () => {
    const h = setup({ sha: "abc" });
    act(() => h.result.current.up());
    act(() => h.result.current.openCommit());
    act(() => h.result.current.up());
    act(() => h.result.current.openCommit());
    expect(h.result.current.level).toBe("commit");
  });

  it("stepping bumps tick/stepDir, keeps the level and does not move focus", () => {
    const h = setup({ sha: "abc" });
    flush();
    (root.querySelector("#up") as HTMLElement).focus();
    act(() => h.result.current.noteStep("older"));
    h.rerender({ sha: "def", resetKey: "wt|worktree", visible: true });
    flush();
    expect(h.result.current.level).toBe("commit");
    expect(h.result.current.tick).toBe(0);
    expect(h.result.current.stepDir).toBe("older");
    expect(h.result.current.announcing).toBe(true);
    expect(document.activeElement).toBe(root.querySelector("#up"));
  });

  it("is quiet on first mount from a persisted selection and after a worktree switch", () => {
    const h = setup({ sha: "abc" });
    expect(h.result.current.announcing).toBe(false);
    act(() => h.result.current.noteStep("newer"));
    expect(h.result.current.announcing).toBe(true);
    act(() => h.result.current.up());
    h.rerender({ sha: "abc", resetKey: "wt2|worktree", visible: true });
    expect(h.result.current.level).toBe("commit");
    expect(h.result.current.tick).toBe(-1);
    expect(h.result.current.stepDir).toBeNull();
    expect(h.result.current.announcing).toBe(false);
  });

  it("clear (Esc at list) stays at list and sha null keeps it there", () => {
    const h = setup({ sha: "abc" });
    act(() => h.result.current.clear());
    h.rerender({ sha: null, resetKey: "wt|worktree", visible: true });
    expect(h.result.current.level).toBe("list");
  });

  it("a hidden dock with nothing open focuses nothing inside the sidebar", () => {
    setup({ sha: null, visible: false });
    flush();
    expect(document.activeElement).toBe(document.body);
  });
});
