import { useEffect, type MouseEvent, type ReactNode } from "react";
import { StatusDot } from "@/components/layout/StatusDot";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { sessionStatus } from "@/lib/worktreeStatus";
import { LinkChip } from "./LinkChip";
import type { ChipKind } from "@/lib/links/chipKind";
import { dispatchLink } from "@/lib/links/linkHandlers";
import { isTauri } from "@/lib/links/openExternal";
import { requestRefs, useConfirmedCommit, useForge } from "@/lib/links/refStore";
import type { LinkContext, LinkTarget } from "@/lib/links/types";

/**
 * Mentions that are only CANDIDATES in the text (`vst://session|worktree|commit|ref`): each component
 * renders its children unchanged until the target is confirmed, then an anchor.
 */
interface Props {
  ctx: LinkContext;
  children: ReactNode;
}

function AppAnchor({ target, kind, leading, href, title, ctx, children }: Props & { target: LinkTarget; kind: ChipKind; leading?: ReactNode; href: string; title: string }) {
  const onClick = (ev: MouseEvent<HTMLAnchorElement>) => {
    ev.preventDefault();
    dispatchLink(target, ctx, ev.nativeEvent);
  };
  return (
    <LinkChip kind={kind} leading={leading} href={href} className="md-path-link md-entity-link" title={title} onClick={onClick}>
      {children}
    </LinkChip>
  );
}

/**
 * One id Set per store array reference, so each candidate is an O(1) `has` instead of a `.some()` scan
 * on every store update (a long message can hold dozens of candidates).
 */
const idSets = new WeakMap<ReadonlyArray<{ id: string }>, Set<string>>();
function idSetOf(list: ReadonlyArray<{ id: string }>): Set<string> {
  let set = idSets.get(list);
  if (!set) {
    set = new Set(list.map((x) => x.id));
    idSets.set(list, set);
  }
  return set;
}

/** A session / worktree id: a link once the id is known to the server store. Needs no `ctx.api`. */
export function EntityLink({ kind, id, ctx, children }: Props & { kind: "session" | "worktree"; id: string }) {
  const known = useServerStore((s) => idSetOf(kind === "session" ? s.sessions : s.worktrees).has(id));
  const session = useServerStore((s) => (kind === "session" && known ? s.sessions.find((x) => x.id === id) : undefined));
  const worktree = useServerStore((s) => (kind === "worktree" && known ? s.worktrees.find((x) => x.id === id) : undefined));
  // Pane status rule: the live map first, the server snapshot second (never `lifecycleState`).
  const liveState = useWorkspaceStore((s) => (kind === "session" ? s.sessionStates[id] : undefined));
  if (!known) return <>{children}</>;
  const state = liveState ?? session?.state;
  const descriptive = kind === "session" ? (session?.name ?? "") : (worktree?.name ?? worktree?.branch ?? "");
  const noun = kind === "session" ? "Session" : "Worktree";
  return (
    <AppAnchor
      target={{ kind, id }}
      kind={kind}
      leading={kind === "session" && state ? <StatusDot status={sessionStatus(state)} pr={null} /> : undefined}
      href={`vst://${kind}?id=${encodeURIComponent(id)}`}
      title={descriptive ? `${noun} ${descriptive} (${id})` : `${noun} ${id}`}
      ctx={ctx}
    >
      {children}
    </AppAnchor>
  );
}

/**
 * A commit mention: plain text until the daemon confirms the sha is a commit of this context's repo
 * (`resolve-refs`, requested from an effect and batched by `refStore`), then an anchor to its diff.
 */
export function CommitLink({ sha, ctx, children }: Props & { sha: string }) {
  const { api, contextId, scope } = ctx;
  const full = useConfirmedCommit(scope, contextId, sha);
  useEffect(() => {
    if (api && contextId) requestRefs(api, contextId, scope, [sha]);
  }, [api, contextId, scope, sha]);
  if (!full) return <>{children}</>;
  return (
    <AppAnchor target={{ kind: "commit", sha: full }} kind="commit" href={`vst://commit?sha=${full}`} title={`Commit ${full.slice(0, 12)}`} ctx={ctx}>
      {children}
    </AppAnchor>
  );
}

/** `https://…` forge URLs only; anything else (or credentials in the URL) yields no link. */
function forgeIssueUrl(forge: { provider: string; webUrl: string } | undefined, n: number): string | null {
  if (!forge || !forge.webUrl.startsWith("https://")) return null;
  try {
    const u = new URL(forge.webUrl);
    if (u.protocol !== "https:" || u.username || u.password) return null;
  } catch {
    return null;
  }
  const base = forge.webUrl.replace(/\/+$/, "");
  return forge.provider === "gitlab" ? `${base}/-/issues/${n}` : `${base}/issues/${n}`;
}

/**
 * `#123`: plain text unless the repo has a known GitHub/GitLab remote; then a real `<a href>` to the
 * forge issue page (the forge redirects a PR number to the pull request). Browser: new tab natively.
 */
export function ForgeRefLink({ number, ctx, children }: Props & { number: number }) {
  const { api, contextId, scope } = ctx;
  const forge = useForge(scope, contextId);
  useEffect(() => {
    if (api && contextId) requestRefs(api, contextId, scope, [], { forge: true });
  }, [api, contextId, scope]);
  const url = forgeIssueUrl(forge, number);
  if (!url) return <>{children}</>;
  const inTauri = isTauri();
  const onClick = (ev: MouseEvent<HTMLAnchorElement>) => {
    if (!inTauri) return; // browser: native new-tab navigation, popup-blocker safe
    ev.preventDefault();
    dispatchLink({ kind: "external", url }, ctx, ev.nativeEvent);
  };
  return (
    <LinkChip
      kind="pr"
      href={url}
      className="md-entity-link"
      title={url}
      target={inTauri ? undefined : "_blank"}
      rel={inTauri ? undefined : "noopener noreferrer"}
      onClick={onClick}
    >
      {children}
    </LinkChip>
  );
}
