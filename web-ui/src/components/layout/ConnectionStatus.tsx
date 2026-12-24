import { useEffect, useRef, useState } from "react";
import { api } from "@/api";
import type { ConnectionState } from "@/api";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import { useWorkspaceStore } from "@/hooks/useStore";

const ONLINE_DOT_BOX = { display: "inline-flex", alignItems: "center", padding: "0 var(--space-1)" } as const;
const ONLINE_DOT = { width: 7, height: 7, borderRadius: "50%", background: "var(--success, currentColor)" } as const;

export function ConnectionStatus() {
  const restarting = useUpdateStore((s) => s.restarting);
  const machineName = useWorkspaceStore((s) => s.machine?.name);
  const [state, setState] = useState<ConnectionState>(() => api.getConnectionState());
  const [showRecovered, setShowRecovered] = useState(false);
  const hasEverBeenOnline = useRef(state === "online");

  useEffect(() => {
    let prev: ConnectionState = api.getConnectionState();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = api.subscribeConnection((s) => {
      if (s === "online") hasEverBeenOnline.current = true;
      setState(s);
      if (s === "online" && prev !== "online") {
        setShowRecovered(true);
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => setShowRecovered(false), 1500);
      }
      prev = s;
    });
    return () => {
      unsub();
      if (timer) clearTimeout(timer);
    };
  }, []);

  if (restarting) return null;

  // Online: just a dot naming the machine. Deliberately not `.conn-pill`, which reserves pill width.
  if (state === "online" && !showRecovered) {
    const title = machineName ? `Connected to the daemon on ${machineName}` : "Connected";
    return (
      <span className="conn-dot" role="img" aria-label={title} title={title} style={ONLINE_DOT_BOX}>
        <span aria-hidden style={ONLINE_DOT} />
      </span>
    );
  }

  const label =
    state === "online"
      ? "Connected"
      : state === "disconnected"
        ? "Disconnected"
        : hasEverBeenOnline.current
          ? "Reconnecting…"
          : "Connecting…";

  const variant = state === "online" ? "online" : state;

  const onRetry = () => api.retryConnection();

  return (
    <span
      className={`conn-pill conn-pill--${variant}`}
      role="status"
      aria-live="polite"
      title={label}
    >
      <span className="conn-pill__dot" aria-hidden />
      <span className="conn-pill__label">{label}</span>
      {state === "disconnected" && (
        <button
          type="button"
          className="conn-pill__retry"
          onClick={onRetry}
          aria-label="Retry connection"
        >
          Retry
        </button>
      )}
    </span>
  );
}
