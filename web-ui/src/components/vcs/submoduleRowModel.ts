import type { SubmoduleInfo } from "@/api/types";

export type RangeIcon = "arrow-up" | "diff" | "plus" | "alert" | "equal";
export type FlagIcon = "pin" | "pencil" | "dashed";
/** Chip kind (one rule: tint fill + icon + text): `chg` = changed/new/differs, `warn` = needs attention, `calm` =
 *  nothing to do (icon + text, no fill). */
export type ChipKind = "chg" | "warn" | "calm";

export interface SubmoduleRowModel {
  /** Range vs the base pin; null = show nothing (all history, project scope, no base, uninitialized). */
  range: {
    text: string;
    icon: RangeIcon | null;
    tone: "muted" | "secondary" | "warning";
    kind: ChipKind;
    title: string;
  } | null;
  /** Local state flags, shown on their own line whatever the range scope. */
  flags: Array<{
    id: "unrecorded" | "dirty" | "uninit";
    text: string;
    icon: FlagIcon;
    tone: "muted" | "warning";
    kind: ChipKind;
    title: string;
  }>;
  /** Checked-out branch, or "detached". */
  branch: string;
  sha: string | null;
}

const short = (s: string | null | undefined): string => (s ? s.slice(0, 7) : "");

/**
 * Pure view model for one submodule row. Never reads the legacy `status`:
 * the range comes from `base` (vs the worktree's base pin), the flags from
 * `recorded` / `dirty` / `status === "uninitialized"`.
 *
 * `ownCommitsOnly` is the EFFECTIVE flag (false under project scope or "all history"):
 * then the range text is hidden but the flags stay. `hasBase` is false when the
 * worktree has no base branch to compare with (project scope).
 */
export function describeSubmodule(
  s: SubmoduleInfo,
  ownCommitsOnly: boolean,
  compareBranch: string,
  hasBase: boolean,
): SubmoduleRowModel {
  const flags: SubmoduleRowModel["flags"] = [];
  const uninit = s.status === "uninitialized";
  if (uninit) {
    flags.push({ id: "uninit", text: "not initialized", icon: "dashed", tone: "muted", kind: "calm", title: "This submodule has not been checked out." });
  } else {
    if (s.recorded === false) {
      flags.push({
        id: "unrecorded",
        text: "pointer not recorded",
        icon: "pin",
        tone: "warning",
        kind: "warn",
        title: `Parent records ${short(s.recordedSha) || "another commit"}, checkout is ${short(s.sha)}.`,
      });
    }
    if ((s.dirty ?? 0) > 0) {
      flags.push({
        id: "dirty",
        text: `${s.dirty} uncommitted`,
        icon: "pencil",
        tone: "warning",
        kind: "warn",
        title: `${s.dirty} uncommitted change${s.dirty === 1 ? "" : "s"} in the submodule.`,
      });
    }
  }

  let range: SubmoduleRowModel["range"] = null;
  if (ownCommitsOnly && hasBase && !uninit) {
    if (s.probeFailed) {
      range = { text: "—", icon: null, tone: "muted", kind: "calm", title: "Couldn't compare with the base" };
    } else if (s.base) {
      const b = s.base;
      const pin = short(b.pin);
      switch (b.kind) {
        case "same":
          range = { text: `same as ${compareBranch}`, icon: "equal", tone: "muted", kind: "calm", title: `Same commit as ${compareBranch}'s pin ${pin}`.trim() };
          break;
        case "ahead":
          range = {
            text: `${b.ahead ?? 0} since ${compareBranch}`,
            icon: "arrow-up",
            tone: "secondary",
            kind: "chg",
            title: `${b.ahead ?? 0} commit${b.ahead === 1 ? "" : "s"} past ${compareBranch}'s pin ${pin}`.trim(),
          };
          break;
        case "differs":
          range = {
            text: `differs from ${compareBranch}`,
            icon: "diff",
            tone: "secondary",
            kind: "chg",
            title: `${b.behind ?? 0} behind, ${b.ahead ?? 0} ahead of ${compareBranch}'s pin ${pin} (where this branch forked; ${compareBranch} may have moved it since)`,
          };
          break;
        case "new":
          range = { text: `new since ${compareBranch}`, icon: "plus", tone: "secondary", kind: "chg", title: `${compareBranch} does not have this submodule` };
          break;
        case "missing":
          range = {
            text: `${compareBranch}'s pin missing`,
            icon: "alert",
            tone: "warning",
            kind: "warn",
            title: `${compareBranch} pins ${pin}, which this checkout does not have.`,
          };
          break;
      }
    }
  }

  return { range, flags, branch: s.headBranch || "detached", sha: s.shortSha };
}
