import { useEffect, useState } from "react";
import type { ApiInstance, ConnectionState } from "@/api";

const up = (s: ConnectionState | undefined) => s === undefined || s === "online";

/** Daemon connection is up. The shared kit has this hook but does not export it. */
export function useOnline(api: ApiInstance): boolean {
  const [online, setOnline] = useState(() => up(api.getConnectionState?.()));
  useEffect(() => {
    setOnline(up(api.getConnectionState?.()));
    return api.subscribeConnection?.((s) => setOnline(up(s)));
  }, [api]);
  return online;
}
