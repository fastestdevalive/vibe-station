import type { ApiInstance } from "@/api";
import type { PermissionLevel, SupportedCli } from "@/api/types";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { AskCaveat, AskCaveats, askCaveatsOf, askUnsupportedOf } from "@/components/permissions/AskCaveat";
import { ASK_EXPLANATION } from "@/components/permissions/permissionLabels";
import { useGlobalPermissionDefault } from "@/components/permissions/useGlobalPermissionDefault";

const AUTO_DEFAULT_TEXT =
  "Agents run on Auto-approve by default (no prompts). Applies to all your agents. Override per worktree or agent, or change it later in Settings → Permissions.";

/** Onboarding view of the global permissions default; shares state with Settings via the hook. */
export function OobePermissionsRow({ api, clis }: { api: ApiInstance; clis: SupportedCli[] }) {
  const { level, loading, saving, error, setLevel } = useGlobalPermissionDefault(api);
  const detected = clis.filter((c) => c.detected);

  return (
    <div data-testid="oobe-permissions" style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--space-2) var(--space-3)" }}>
        <span style={{ fontSize: "var(--fs-ui)", fontWeight: 500, color: "var(--fg-primary)" }}>Permissions</span>
        <SegmentedControl
          value={level}
          options={[
            { value: "ask", label: "Ask" },
            { value: "auto_approve", label: "Auto-approve" },
          ]}
          disabled={loading || saving}
          onChange={(v) => void setLevel(v as PermissionLevel)}
        />
      </div>
      <p style={{ margin: 0, fontSize: "var(--fs-meta)", color: "var(--fg-muted)", lineHeight: 1.5 }}>
        {level === "ask" ? ASK_EXPLANATION : AUTO_DEFAULT_TEXT}
      </p>
      {level === "ask" ? (
        <>
          <AskCaveats texts={askCaveatsOf(detected)} />
          {askUnsupportedOf(detected).map((t) => (
            <AskCaveat key={t} text={t} cantAsk />
          ))}
        </>
      ) : null}
      {error ? (
        <div className="field-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
