import { useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import type { McpAccess } from "@/api/types";
import { AccessOptions, CopyButton, StatusLine } from "./parts";
import { accessLabel, errorText, FULL_WARNING } from "./mcpLabels";
import { clearConnectCode, createConnectCode, setMcpStatus, useMcpStore } from "./useMcp";

/**
 * "Connect an app": pick a level, get a one-time code to paste into the app's sign-in page.
 * The code is the only thing that lets an app in, so it is never filled in for the user.
 */
export function McpConnect({ api }: { api: Pick<ApiInstance, "createMcpConnectCode" | "cancelMcpConnectCode"> }) {
  const connect = useMcpStore((s) => s.connect);
  const [picking, setPicking] = useState(false);
  const [access, setAccess] = useState<McpAccess>("control_ask");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!connect) return;
    const timer = setTimeout(clearConnectCode, Math.max(connect.expiresAt * 1000 - Date.now(), 0));
    return () => clearTimeout(timer);
  }, [connect]);

  async function run(call: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await call();
    } catch (err) {
      setError(errorText(err, fallback));
    } finally {
      setBusy(false);
    }
  }
  const create = () =>
    void run(async () => {
      await createConnectCode(api, access);
      setPicking(false);
    }, "Couldn't create a code.");
  const cancel = () =>
    void run(async () => {
      setMcpStatus(await api.cancelMcpConnectCode());
      clearConnectCode();
    }, "Couldn't cancel the code.");

  let content;
  if (connect) {
    content = (
      <>
        <h4>Paste this code into the app's sign-in page</h4>
        <div className="mcp-code selectable">{connect.code}</div>
        <p>
          {accessLabel(connect.access)}. Works once, for 10 minutes. Anyone with this code can connect, so only paste it into a
          sign-in page you opened yourself.
        </p>
        <div className="mcp-actions">
          <button type="button" className="btn btn--secondary mcp-btn-sm" disabled={busy} onClick={cancel}>
            Cancel
          </button>
          <CopyButton text={connect.code} />
        </div>
      </>
    );
  } else if (picking) {
    content = (
      <>
        <h4>What may the app do?</h4>
        <AccessOptions value={access} onPick={setAccess} />
        {access === "full" ? <StatusLine tone="warn">{FULL_WARNING}</StatusLine> : null}
        <div className="mcp-actions">
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => setPicking(false)}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={busy} onClick={create}>
            Create code
          </button>
        </div>
      </>
    );
  } else {
    content = (
      <button
        type="button"
        className="btn btn--secondary mcp-connect__start"
        onClick={() => {
          setAccess("control_ask");
          setError(null);
          setPicking(true);
        }}
      >
        Connect an app
      </button>
    );
  }

  return (
    <div className="mcp-connect">
      {content}
      {error ? <div className="mcp-error" role="alert">{error}</div> : null}
    </div>
  );
}
