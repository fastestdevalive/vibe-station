import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { accountOf, accountState, isAccountRemoved, sessionCli, showsAccount } from "@/lib/accounts";
import { useServerStore } from "@/hooks/useServerStore";
import { useModesStore, useModesSync } from "@/store/modesStore";
import { AccountChip } from "./AccountChip";

/**
 * An agent row's account mark: the 16px monogram (never truncated, never text)
 * whose title and accessible name carry the full account name and state, or
 * the removed mark when the stored account id is no longer listed. Only for
 * an account that is not the CLI's system login, and hidden for a CLI with a
 * single account (unless its own account was removed) (Requirement 14). Rows
 * place it on the right, just left of the relative time.
 *
 * Reads the one server source (`useServerStore.accounts`) and resolves the
 * session's CLI from the modes cache; no harness-name checks (R3).
 */
export function AccountBadge({
  session,
  api,
}: {
  session: Pick<Session, "modeId" | "draftConfig" | "accountId">;
  /** Loads the modes cache when nothing else on the route has. */
  api?: ApiInstance;
}) {
  useModesSync(api);
  const accounts = useServerStore((s) => s.accounts);
  const accountsLoaded = useServerStore((s) => s.accountsLoaded);
  const modes = useModesStore((s) => s.modes);
  const cli = sessionCli(session, modes);
  if (!cli || !showsAccount(accounts, accountsLoaded, cli, session.accountId)) return null;
  const acct = accountOf(accounts, cli, session.accountId);
  // The system login is unmarked while healthy; signed out, waiting or limited still shows.
  if (acct) return acct.id === "system" && ["ok", "unverified"].includes(accountState(acct)) ? null : <AccountChip variant="mark" account={acct} />;
  if (!isAccountRemoved(accounts, accountsLoaded, cli, session.accountId)) return null;
  return <AccountChip variant="mark" removed />;
}
