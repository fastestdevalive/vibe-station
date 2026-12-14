import type { PrStatus } from "@/api/types";
import { forgeMeta } from "@/lib/forge";

/**
 * Text for the dashboard's PR-error chip, or null when nothing needs the user.
 * A missing sign-in is one problem per forge however many worktrees it covers,
 * and names the fix; `auth`/`not_found` are per-repo, so they count worktrees.
 * `unsupported`, `transient` and stale values never raise the chip.
 */
export function prErrorChipLabel(statuses: ReadonlyArray<PrStatus | null | undefined>): string | null {
  const signedOut = new Set<string>();
  let failing = 0;
  for (const status of statuses) {
    if (status?.errorKind === "no_credentials") {
      signedOut.add(forgeMeta(status.provider).name);
    } else if (status?.errorKind === "auth" || status?.errorKind === "not_found") {
      failing += 1;
    }
  }
  const signIn = signedOut.size > 0 ? `sign in to ${[...signedOut].sort().join(" and ")}` : null;
  if (failing === 0) {
    return signIn ? `PR status unavailable — ${signIn}` : null;
  }
  const worktrees = `${failing} worktree${failing === 1 ? "" : "s"}`;
  // Kept apart from the sign-in, so the count is not read as that forge's.
  return signIn
    ? `PR status unavailable — ${signIn}; check access for ${worktrees}`
    : `PR status unavailable (${worktrees})`;
}
