import { createContext, useContext } from "react";
import type { LinkContext } from "@/lib/links/types";

/**
 * The chat's link context for rows that render plain text (tool rows, command output). `MessageList`
 * provides it; no provider (or a context without api/contextId) means plain text, never a link.
 */
const LinkContextReact = createContext<LinkContext | null>(null);

export const LinkContextProvider = LinkContextReact.Provider;

export function useLinkContext(): LinkContext | null {
  return useContext(LinkContextReact);
}

/** True when links can resolve against a file context. */
export function canLink(ctx: LinkContext | null): ctx is LinkContext {
  return !!ctx && !!ctx.api && !!ctx.contextId;
}
