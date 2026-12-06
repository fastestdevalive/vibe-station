import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export type SidebarLevel = "commit" | "list";
export type StepDir = "older" | "newer";

// The active COMMIT row only: the submodule header toggle also carries aria-current and comes first in the DOM.
const ACTIVE_COMMIT_ROW = ".vcs-row__btn[aria-current='true']";

export interface UseSidebarLevelArgs {
  /** The open commit (store selection); null = nothing open, which forces the list level. */
  sha: string | null;
  /** The open commit's submodule, if any (a change of it re-scrolls the list's active row on Back). */
  sub: string | undefined;
  /** Resets the level (and goes quiet) when the worktree/scope changes. */
  resetKey: string;
  /** The `.vcs-sidebar` element: every focus query is scoped to the ACTIVE level inside it. */
  sidebarRef: RefObject<HTMLElement | null>;
  /** The dock is shown (hidden dock: nothing to focus inside). */
  sidebarVisible: boolean;
  /** The dock's list has rows (a cold list focuses once they exist). */
  hasRows: boolean;
  /** Focus target while the dock is hidden and nothing is open. */
  showCommitsRef: RefObject<HTMLElement | null>;
}

export interface SidebarLevelApi {
  /** The visible level (`list` whenever `sha` is null). Drives `VcsSidebar`'s `data-level`. */
  level: SidebarLevel;
  /** Step counter: -1 until the first step; `VcsSidebar` renders its parity to restart the step fade. */
  tick: number;
  stepDir: StepDir | null;
  /** The live region speaks only after a user open or step (never on reload/worktree switch/Back). */
  announcing: boolean;
  openCommit: () => void;
  up: () => void;
  clear: () => void;
  noteStep: (dir: StepDir) => void;
}

function firstIn(root: HTMLElement | null, level: SidebarLevel, selector: string): HTMLElement | null {
  return root?.querySelector<HTMLElement>(`.vcs-sidebar__level--${level} ${selector}`) ?? null;
}

/** True when stealing focus is polite: nothing is focused, or focus is already inside this tool panel. A terminal
 *  or composer elsewhere keeps its focus (reload, worktree switch and Ctrl+E from the terminal must not pull it away). */
function mayTakeFocus(root: HTMLElement | null): boolean {
  const a = document.activeElement;
  if (!a || a === document.body) return true;
  const panel = root?.closest(".tool-panel");
  return !!panel && panel.contains(a);
}

/**
 * The sidebar's level state machine and its focus moves, in one place (ONE writer of `level`, `tick`, focus).
 * Level changes are pure state: the CSS transition retargets from wherever it is, so rapid open/back taps just
 * flip the attribute and the last write wins. Focus always queries the ACTIVE level (the other one is inert).
 */
export function useSidebarLevel({
  sha,
  sub,
  resetKey,
  sidebarRef,
  sidebarVisible,
  hasRows,
  showCommitsRef,
}: UseSidebarLevelArgs): SidebarLevelApi {
  const [levelState, setLevelState] = useState<SidebarLevel>("commit");
  const [tick, setTick] = useState(-1);
  const [stepDir, setStepDir] = useState<StepDir | null>(null);
  const [announcing, setAnnouncing] = useState(false);
  const level: SidebarLevel = sha === null ? "list" : levelState;

  // A worktree/scope switch resets to the detail view with no motion cues and a quiet live region.
  useEffect(() => {
    setLevelState("commit");
    setTick(-1);
    setStepDir(null);
    setAnnouncing(false);
  }, [resetKey]);

  const openCommit = useCallback(() => {
    setLevelState("commit");
    setAnnouncing(true);
  }, []);
  const up = useCallback(() => {
    setLevelState("list");
    setAnnouncing(false);
  }, []);
  const clear = useCallback(() => {
    setLevelState("list");
    setAnnouncing(false);
  }, []);
  const noteStep = useCallback((dir: StepDir) => {
    setStepDir(dir);
    setTick((t) => t + 1);
    setAnnouncing(true);
  }, []);

  // Level flips: going in focuses the first file row (else Back while files load); coming back focuses the open
  // commit's row (else the first) and scrolls it into view.
  const prevLevel = useRef<SidebarLevel>(level);
  useEffect(() => {
    const was = prevLevel.current;
    prevLevel.current = level;
    if (was === level) return;
    const id = requestAnimationFrame(() => {
      const root = sidebarRef.current;
      if (level === "commit") {
        const target =
          firstIn(root, "commit", "[tabindex='0']") ??
          firstIn(root, "commit", ".vcs-commit-detail__up") ??
          firstIn(root, "commit", "[tabindex]");
        target?.focus({ preventScroll: true });
      } else if (sha !== null) {
        const target = firstIn(root, "list", ACTIVE_COMMIT_ROW) ?? firstIn(root, "list", ".vcs-row__btn");
        target?.focus({ preventScroll: true });
        if (target && typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "nearest" });
      }
    });
    return () => cancelAnimationFrame(id);
  }, [level, sha, sidebarRef]);

  // Back-to-list with a different open commit/submodule (or rows arriving late): keep the active row in view.
  useEffect(() => {
    if (sha === null || level !== "list") return;
    const id = requestAnimationFrame(() => {
      const el = firstIn(sidebarRef.current, "list", ACTIVE_COMMIT_ROW);
      if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(id);
  }, [sha, sub, level, hasRows, sidebarRef]);

  // Dock shown / first mount only (never on a step): focus the active level's first row. A hidden dock forgets
  // its focus, so showing it again re-focuses; hidden with nothing open -> the Show commits button.
  const focusedFor = useRef<string | null>(null);
  const levelRef = useRef(level);
  levelRef.current = level;
  const shaOpen = sha !== null;
  useEffect(() => {
    const key = `${sidebarVisible}`;
    if (focusedFor.current === key) return;
    if (!sidebarVisible) focusedFor.current = null;
    const id = requestAnimationFrame(() => {
      const root = sidebarRef.current;
      if (!mayTakeFocus(root)) {
        focusedFor.current = key;
        return;
      }
      const active = levelRef.current;
      let target: HTMLElement | null;
      if (!sidebarVisible) target = shaOpen ? null : showCommitsRef.current;
      else if (!shaOpen) target = firstIn(root, "list", ".vcs-row__btn");
      else if (active === "commit")
        target = firstIn(root, "commit", "[tabindex='0']") ?? firstIn(root, "commit", "[tabindex]");
      else target = firstIn(root, "list", ACTIVE_COMMIT_ROW) ?? firstIn(root, "list", ".vcs-row__btn");
      if (!target) return;
      target.focus({ preventScroll: true });
      focusedFor.current = key;
    });
    return () => cancelAnimationFrame(id);
  }, [sidebarVisible, shaOpen, hasRows, sidebarRef, showCommitsRef]);

  return { level, tick, stepDir, announcing, openCommit, up, clear, noteStep };
}
