import { useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import { accountOf, accountStateWord, sessionAccountName, showsAccount, isAccountRemoved } from "@/lib/accounts";
import { useServerStore } from "@/hooks/useServerStore";
import { AccountChip } from "./AccountChip";
import { SwitchAccountMenu } from "./SwitchAccountMenu";
import { SwitchRefusal } from "./SwitchRefusal";
import { useAccountSwitch, type SwitchSession } from "./useAccountSwitch";
import "./accounts.css";

interface SessionAccountSwitchProps {
  api: Pick<ApiInstance, "switchSessionAccount">;
  session: SwitchSession & { accountId?: string | null };
  /** The session's CLI (from its mode / meta; server data, never a harness name). */
  cli: string | null | undefined;
}

/**
 * The one account control of an agent pane (R1F-12): the account mark as a
 * button (no name, no chevron), opening the compact switch menu. Chat and Terminal panes mount the
 * same component. Hidden for a single-account CLI unless the session's own
 * account was removed.
 */
export function SessionAccountSwitch({ api, session, cli }: SessionAccountSwitchProps) {
  const accounts = useServerStore((s) => s.accounts);
  const accountsLoaded = useServerStore((s) => s.accountsLoaded);
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { switchTo, error, fallback, clearError } = useAccountSwitch(api, session);

  if (!cli) return null;
  const acct = accountOf(accounts, cli, session.accountId);
  // A signed-out account always shows its mark, so the banner above names a
  // visible account even when it is the only one.
  const signedOut = acct?.auth === "signed_out";
  if (!signedOut && !showsAccount(accounts, accountsLoaded, cli, session.accountId)) return null;
  const removed = isAccountRemoved(accounts, accountsLoaded, cli, session.accountId);
  const name = sessionAccountName(accounts, cli, session.accountId);
  if (!name) return null;

  const stateWord = acct && !removed ? accountStateWord(acct) : null;
  const label = `Account: ${name}${stateWord ? `, ${stateWord}` : ""}`;

  const close = () => {
    setMenuOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <span className="session-account">
      <span className="session-account__anchor">
        <button
          ref={triggerRef}
          type="button"
          className="session-account__btn session-account__btn--mark"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={label}
          onClick={() => (menuOpen ? close() : setMenuOpen(true))}
        >
          <AccountChip variant="mark" account={acct} removed={removed} />
        </button>
        {menuOpen ? (
          <SwitchAccountMenu
            cli={cli}
            currentAccountId={session.accountId}
            anchorRef={triggerRef}
            density="compact"
            onPick={(id) => {
              setMenuOpen(false);
              const target = accountOf(accounts, cli, id);
              if (target) void switchTo(target);
            }}
            onClose={close}
          />
        ) : null}
        {error ? <SwitchRefusal message={error} fallback={fallback} anchorRef={triggerRef} onClose={clearError} /> : null}
      </span>
    </span>
  );
}
