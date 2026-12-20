import { useEffect, useState } from "react";
import { AlertTriangle, Info } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { PermissionLevel, SupportedCli } from "@/api/types";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { cliDisplayName } from "@/lib/cliNames";
import { AskCaveats, askCaveatsOf } from "@/components/permissions/AskCaveat";
import { formatPermissionChangeNotice } from "@/components/permissions/permissionLabels";
import { useGlobalPermissionDefault } from "@/components/permissions/useGlobalPermissionDefault";
import { SectionHeader } from "./SectionHeader";
import { SettingsRow } from "./SettingsRow";

export function PermissionsSetting({ api }: { api: ApiInstance }) {
  const { level, loading, saving, error, notice, setLevel, dismissNotice } =
    useGlobalPermissionDefault(api);
  const [clis, setClis] = useState<SupportedCli[]>([]);

  useEffect(() => {
    let cancelled = false;
    const load =
      typeof api.getSupportedClis === "function"
        ? api.getSupportedClis().catch(() => [] as SupportedCli[])
        : Promise.resolve([] as SupportedCli[]);
    void load.then((supported) => {
      if (!cancelled) setClis(supported);
    });
    return () => {
      cancelled = true;
    };
  }, [api]);

  return (
    <div className="settings-section perm-settings">
      <SectionHeader
        title="Permissions"
        description="Whether agents ask before running commands, editing files or fetching URLs. Worktrees and agents can override this."
      />

      <SettingsRow
        label="Default for agents"
        description={
          <>
            <span>
              Ask: Rich Chat shows a card above the composer; Terminal agents ask in the terminal.
              Auto-approve: everything runs without asking.
            </span>
            <br />
            <span>
              Ask is a guardrail against surprises, not a sandbox: an agent allowed to run commands
              can do anything you can.
            </span>
          </>
        }
        control={
          <SegmentedControl
            value={level}
            options={[
              { value: "ask", label: "Ask" },
              { value: "auto_approve", label: "Auto-approve" },
            ]}
            disabled={loading || saving}
            onChange={(v) => void setLevel(v as PermissionLevel)}
          />
        }
      />

      {level === "ask" ? <AskCaveats texts={askCaveatsOf(clis)} /> : null}

      {error ? (
        <div className="settings-banner settings-banner--error" role="alert">
          {error}
        </div>
      ) : null}

      {notice ? (
        (() => {
          const formatted = formatPermissionChangeNotice(notice, level);
          return (
            <div className="perm-settings__notice" role="status">
              {formatted.cannotAskText ? (
                <AlertTriangle size={14} aria-hidden="true" className="perm-settings__notice-icon" />
              ) : (
                <Info size={14} aria-hidden="true" className="perm-settings__notice-icon" />
              )}
              <span className="perm-settings__notice-body">
                {formatted.lead}
                {formatted.cannotAskText ? (
                  <>
                    {" "}
                    <strong>{formatted.cannotAskText}</strong>
                  </>
                ) : null}
                {formatted.waitingText ? (
                  <>
                    {" "}
                    <strong>{formatted.waitingText}</strong>
                  </>
                ) : null}
              </span>
              <button
                type="button"
                className="perm-settings__dismiss"
                onClick={dismissNotice}
              >
                Dismiss
              </button>
            </div>
          );
        })()
      ) : null}

      {clis.length > 0 ? (
        <div style={{ marginTop: 18, display: "flex", flexDirection: "column", gap: 8 }}>
          <span style={{ fontWeight: 500, fontSize: "var(--fs-ui)" }}>
            What Ask does per harness
          </span>
          <div className="settings-card" style={{ overflow: "hidden", padding: 0 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--fs-meta)" }}>
              <thead>
                <tr style={{ borderBottom: "1px solid var(--border-default)", color: "var(--fg-muted)" }}>
                  <th style={{ textAlign: "left", padding: "6px 10px", fontWeight: 500 }}>Harness</th>
                  <th style={{ textAlign: "left", padding: "6px 10px", fontWeight: 500 }}>Rich Chat</th>
                  <th style={{ textAlign: "left", padding: "6px 10px", fontWeight: 500 }}>Terminal</th>
                </tr>
              </thead>
              <tbody>
                {clis.map((cli) => (
                  <tr key={cli.id} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <td style={{ padding: "6px 10px", color: "var(--fg-primary)" }}>
                      {cliDisplayName(cli.id)}
                    </td>
                    <td
                      style={{
                        padding: "6px 10px",
                        color: !cli.supportsJson
                          ? "var(--fg-muted)"
                          : cli.askUnsupportedJson
                            ? "var(--fg-warning)"
                            : "var(--fg-secondary)",
                      }}
                    >
                      {!cli.supportsJson
                        ? "no Rich Chat"
                        : cli.askUnsupportedJson
                          ? "Can't ask yet"
                          : "Card above the composer"}
                    </td>
                    <td
                      style={{
                        padding: "6px 10px",
                        color: cli.askUnsupportedTmux ? "var(--fg-warning)" : "var(--fg-secondary)",
                      }}
                    >
                      {cli.askUnsupportedTmux ? "Can't ask yet" : "Asks in the terminal"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <span style={{ fontSize: "var(--fs-meta)", color: "var(--fg-muted)" }}>
            Where an agent can&apos;t ask, it won&apos;t start in Ask: you pick Terminal or
            Auto-approve for it when you create it.
          </span>
        </div>
      ) : null}

      <div
        className="settings-card"
        style={{ marginTop: 16, display: "flex", gap: 8, alignItems: "flex-start", fontSize: "var(--fs-meta)", color: "var(--fg-secondary)" }}
      >
        <Info size={14} aria-hidden="true" style={{ color: "var(--fg-muted)", flex: "none", marginTop: 2 }} />
        <span>
          Claude won&apos;t ask for tools a project already allows in{" "}
          <code style={{ color: "var(--fg-primary)" }}>.claude/settings.local.json</code>.
          vibe-station never edits that file.
        </span>
      </div>
    </div>
  );
}
