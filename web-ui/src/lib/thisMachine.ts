/**
 * Which hosts mean "the vibe-station machine": loopback names, and the network addresses the daemon reports for its
 * own interfaces (IP literals only, never DNS names). A page address on one of those is opened as `localhost`, so
 * there is one proxy target, history and cookie jar. A server bound only to the network address is not reachable
 * this way.
 */
import { useEffect } from "react";
import type { ApiInstance } from "@/api";
import { isLoopbackHost } from "@/lib/links/classifyLink";

let ownAddresses: ReadonlySet<string> = new Set();

export const setOwnAddresses = (addresses: readonly string[]): void => {
  ownAddresses = new Set(addresses);
};

export const isThisMachine = (host: string): boolean => isLoopbackHost(host) || ownAddresses.has(host);

/** `url` with `localhost` in place of this machine's own network address; anything else is returned as it is. */
export function asLocalhost(url: URL): URL {
  if (!ownAddresses.has(url.hostname)) return url;
  const local = new URL(url.href);
  local.hostname = "localhost";
  return local;
}

/** Keep the daemon's addresses at hand (they change with the network). */
export function useThisMachine(api: ApiInstance): void {
  useEffect(() => {
    const load = () =>
      void api.browserLocalAddresses().then(
        (res) => setOwnAddresses(res.addresses),
        () => {
          /* an older daemon: only loopback counts */
        },
      );
    load();
    return api.on("ws:open", load);
  }, [api]);
}
