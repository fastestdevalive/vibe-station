import { leaveMapForAgent, selectedMapAgent } from "@/components/map/openFromMap";
import { useWorkspaceStore, contextKey } from "@/hooks/useStore";
import { baseOfSession } from "@/lib/baseRoutes";
import { isLoopbackHost } from "./classifyLink";
import { asLocalhost } from "@/lib/thisMachine";
import { openExternal, isTauri } from "./openExternal";
import { emitLinkNotice } from "./linkNotice";

/** Desktop layout width. Phones (<=768px) still show a loopback link in the in-app Browser panel. */
function isDesktopWidth(): boolean {
  return typeof window === "undefined" || window.innerWidth > 768;
}

function isIpLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  if (/^\d+(?:\.\d+){3}$/.test(h)) return h.split(".").every((p) => parseInt(p, 10) <= 255);
  return h.includes(":") && /^[0-9a-fA-F:]+$/.test(h);
}

/**
 * Open a dev-server URL. A loopback link (or, on desktop, one to this machine's own network address) goes to the
 * in-app browser when there is a workspace to show it in; `external` (⌘/Ctrl+click) skips that. Otherwise a loopback
 * link means "the vibe-station
 * machine": when the page itself is served from another host (LAN IP, tailnet, `.local`), the link
 * is rewritten to that host; through a tunnel it cannot be rewritten, so it opens unchanged with a notice.
 */
export async function openLocalDevUrl(url: string, opts: { external?: boolean } = {}): Promise<void> {
  const pageHost = window.location.hostname;
  let u: URL | null = null;
  try {
    u = new URL(url);
  } catch {
    // not parseable: opened unchanged below
  }
  if (!u) return openExternal(url);

  // Phones too: their own browser can't reach this address.
  const local = isDesktopWidth() ? asLocalhost(u) : u;
  if (!opts.external && isLoopbackHost(local.hostname)) {
    let skipInApp = false;
    const selected = selectedMapAgent();
    if (selected) {
      const dest = selected.session ? baseOfSession(selected.session) : selected.base;
      if (dest?.kind === "vibe") {
        skipInApp = true;
      } else {
        const ok = await leaveMapForAgent();
        if (!ok) return;
      }
    }
    if (!skipInApp) {
      const s = useWorkspaceStore.getState();
      const contextId = contextKey(s);
      // A Vibe has no in-app browser: its link opens outside, like one with no workspace.
      if (contextId && s.activeVibeContextId == null) {
        s.openBrowserUrl(local.href, contextId, "link");
        return;
      }
    }
  }

  if (isTauri() || isLoopbackHost(pageHost) || !isLoopbackHost(u.hostname)) return openExternal(url);

  if (isIpLiteral(pageHost) || pageHost.endsWith(".ts.net") || pageHost.endsWith(".local")) {
    u.hostname = pageHost;
    emitLinkNotice(`Opened on ${pageHost} — the dev server must listen on all interfaces`);
    return openExternal(u.href);
  }
  emitLinkNotice("localhost refers to the vibe-station machine; it may not be reachable from this device");
  openExternal(url);
}
