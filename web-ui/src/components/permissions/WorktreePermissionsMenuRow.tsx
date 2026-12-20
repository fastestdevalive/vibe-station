import { useEffect, useState } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, Shield, ShieldOff } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { PermissionChangeResult, PermissionChoice, SupportedCli, Worktree } from "@/api/types";
import { apiErrorText } from "@/lib/apiErrorText";
import { usePermissionsStore } from "@/store/permissionsStore";
import { AskCaveats, askCaveatsOf } from "./AskCaveat";
import { PermissionPicker } from "./PermissionPicker";
import { choiceLabel, formatPermissionChangeNotice, levelLabel } from "./permissionLabels";
import "./permissions.css";

export function WorktreePermissionsMenuItem({
  worktree,
  onOpenSubView,
}: {
  worktree: Worktree;
  onOpenSubView: () => void;
}) {
  const globalDefault = usePermissionsStore((s) => s.globalDefault);
  const choice: PermissionChoice = worktree.permissionChoice ?? "inherit";
  const effectiveLevel = choice === "inherit" ? globalDefault : choice;
  const Icon = effectiveLevel === "ask" ? Shield : ShieldOff;

  return (
    <button
      type="button"
      role="menuitem"
      aria-haspopup="true"
      className="menu-pop__item menu-pop__item--icon"
      onClick={(e) => {
        e.stopPropagation();
        onOpenSubView();
      }}
    >
      <Icon size={13} aria-hidden />
      <span>Permissions</span>
      <span
        style={{
          marginLeft: "auto",
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          color: "var(--fg-muted)",
          fontSize: "var(--fs-meta)",
        }}
      >
        {choiceLabel(choice)}
        <ChevronRight size={12} aria-hidden />
      </span>
    </button>
  );
}

export function WorktreePermissionsSubView({
  api,
  worktree,
  onBack,
}: {
  api: Pick<ApiInstance, "patchWorktreePermissions"> & Partial<Pick<ApiInstance, "getSupportedClis">>;
  worktree: Worktree;
  onBack: () => void;
}) {
  const globalDefault = usePermissionsStore((s) => s.globalDefault);
  const [choice, setChoice] = useState<PermissionChoice>(worktree.permissionChoice ?? "inherit");
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<PermissionChangeResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [clis, setClis] = useState<SupportedCli[]>([]);

  useEffect(() => {
    let live = true;
    void api.getSupportedClis?.().then(
      (c) => live && setClis(c),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api]);

  const effectiveLevel = choice === "inherit" ? globalDefault : choice;

  async function handleChange(next: PermissionChoice) {
    if (next === choice || saving) return;
    setError(null);
    setSaving(true);
    const prev = choice;
    setChoice(next);
    try {
      const res = await api.patchWorktreePermissions(worktree.id, next);
      setResult(res);
    } catch (err) {
      setChoice(prev);
      setError(apiErrorText(err, "Failed to update permissions."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div onClick={(e) => e.stopPropagation()} style={{ width: 256 }}>
      <button
        type="button"
        className="menu-pop__item menu-pop__item--icon"
        style={{ fontWeight: 600 }}
        onClick={onBack}
      >
        <ChevronLeft size={13} aria-hidden />
        Permissions
      </button>
      <div className="perm-sep" />
      <PermissionPicker
        value={choice}
        inheritLabel="Use default"
        inheritDetail={`${levelLabel(globalDefault)}, from Settings`}
        disabled={saving}
        onChange={(c) => void handleChange(c)}
      />
      {effectiveLevel === "ask" ? <AskCaveats texts={askCaveatsOf(clis)} /> : null}
      <div
        style={{
          padding: "8px",
          fontSize: "var(--fs-meta)",
          lineHeight: "var(--lh-meta)",
          color: "var(--fg-muted)",
          borderTop: "1px solid var(--border-subtle)",
          marginTop: 4,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        {error ? <span style={{ color: "var(--fg-danger)" }}>{error}</span> : null}
        {result ? (
          (() => {
            const formatted = formatPermissionChangeNotice(result, globalDefault);
            return (
              <>
                <span>{formatted.lead}</span>
                {formatted.cannotAskText ? (
                  <span style={{ display: "flex", gap: 6, color: "var(--fg-warning)" }}>
                    <AlertTriangle size={13} aria-hidden style={{ flex: "none", marginTop: 2 }} />
                    <span>{formatted.cannotAskText}</span>
                  </span>
                ) : null}
                {formatted.waitingText ? (
                  <span style={{ color: "var(--fg-primary)" }}>{formatted.waitingText}</span>
                ) : null}
              </>
            );
          })()
        ) : (
          <span>Applies to agents here that use the worktree setting.</span>
        )}
      </div>
    </div>
  );
}
