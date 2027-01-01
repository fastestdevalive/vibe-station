import { useEffect, useRef, useState } from "react";
import { openAgent } from "@/components/map/mapNavigation";
import { ChevronDown } from "lucide-react";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { McpAccess, McpApp, McpStatus, McpWaitingAgent } from "@/api/types";
import { ConfirmDialog } from "@/components/dialogs/ConfirmDialog";
import { useEventTargets } from "@/context/DemoEnv";
import { AccessOptions, AppIcon } from "./parts";
import { accessLabel, appDisplayName, appSubline, errorText, expiringInDays } from "./mcpLabels";
import { refetchMcp, setMcpStatus } from "./useMcp";

/** Rows stay locked this long after the list changes: they have just moved under the cursor. */
export const ROWS_SETTLE_MS = 800;

/** "1 agent needs you": to the first waiting agent. */
function WaitingLink({ agents }: { agents: McpWaitingAgent[] }) {
  return (
    <button type="button" className="mcp-link" onClick={() => openAgent(agents[0]!.sessionId)}>
      {agents.length === 1 ? "1 agent needs you" : `${agents.length} agents need you`}
    </button>
  );
}

function AccessMenu({ app, disabled, onPick }: { app: McpApp; disabled: boolean; onPick: (a: McpAccess) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { doc } = useEventTargets();

  // The last row's menu would open below the fold.
  useEffect(() => {
    if (open) menu.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    doc.addEventListener("mousedown", outside);
    return () => doc.removeEventListener("mousedown", outside);
  }, [open, doc]);

  return (
    <div
      className="mcp-access"
      ref={root}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="btn btn--secondary mcp-btn-sm"
        disabled={disabled}
        aria-expanded={open}
        aria-label={`Access for ${app.name}: ${accessLabel(app.access)}`}
        onClick={() => setOpen(!open)}
      >
        {accessLabel(app.access)}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open ? (
        <div className="mcp-access__menu" ref={menu}>
          <AccessOptions
            value={app.access}
            onPick={(a) => {
              setOpen(false);
              trigger.current?.focus();
              if (a !== app.access) onPick(a);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

export function McpApps({ api, status, nowMs }: { api: ApiInstance; status: McpStatus; nowMs: number }) {
  const [raising, setRaising] = useState<McpApp | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const rows = status.apps.map((a) => a.clientId).join(",");
  const [settled, setSettled] = useState(rows);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(rows), ROWS_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [rows]);
  const locked = busy || settled !== rows;

  async function run(call: () => Promise<McpStatus>, fallback: string) {
    setError(null);
    setBusy(true);
    try {
      setMcpStatus(await call());
    } catch (err) {
      // Already gone (removed on another device): that is what was asked for.
      if (err instanceof ApiError && err.status === 404) await refetchMcp();
      else setError(errorText(err, fallback));
    } finally {
      setBusy(false);
    }
  }
  const setAccess = (app: McpApp, access: McpAccess) =>
    void run(() => api.setMcpAccess(app.clientId, access), "Couldn't change access.");

  if (status.apps.length === 0) return null;
  const raisingName = raising ? appDisplayName(raising.name, raising.hostKind) : "";

  return (
    <>
      <h4>Connected apps</h4>
      <ul className="mcp-apps">
        {status.apps.map((app) => (
          <li key={app.clientId} className="mcp-app">
            <AppIcon name={app.name} redirectHost={app.redirectHost} hostKind={app.hostKind} />
            <span className="mcp-app__text">
              <b>{appDisplayName(app.name, app.hostKind)}</b>
              <span className={expiringInDays(app, nowMs) !== null ? "mcp-warn" : undefined}>
                {appSubline(app, status, nowMs)}
                {app.waitingAgents.length > 0 ? (
                  <>
                    {" · "}
                    <WaitingLink agents={app.waitingAgents} />
                  </>
                ) : null}
              </span>
            </span>
            <AccessMenu app={app} disabled={locked} onPick={(a) => (a === "full" ? setRaising(app) : setAccess(app, a))} />
            <button
              type="button"
              className="btn btn--secondary mcp-btn-sm mcp-app__remove"
              aria-label={`Remove ${app.name}`}
              disabled={locked}
              onClick={() => void run(() => api.removeMcpApp(app.clientId), "Couldn't remove the app.")}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      {error ? <div className="mcp-error" role="alert">{error}</div> : null}
      <ConfirmDialog
        open={raising !== null}
        title={`Give ${raisingName} full control?`}
        message={`${raisingName} can start agents that act without asking you. Code can run on this computer with no approval.`}
        confirmLabel="Give full control"
        onConfirm={() => {
          if (raising) setAccess(raising, "full");
          setRaising(null);
        }}
        onCancel={() => setRaising(null)}
      />
    </>
  );
}
