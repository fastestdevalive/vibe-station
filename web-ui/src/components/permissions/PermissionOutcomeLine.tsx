import { Check, Shield, X } from "lucide-react";
import type { PermissionOutcomeLine as PermissionOutcomeData } from "@/api/types";
import { kindPlural } from "./permissionLabels";
import "./permissions.css";

export function PermissionOutcomeLine({ outcome }: { outcome: PermissionOutcomeData }) {
  if (outcome.choice === "allow_kind") {
    const plural = kindPlural(outcome.kind) || outcome.title;
    return (
      <div className="perm-outcome">
        <Shield size={14} aria-hidden="true" style={{ flex: "none" }} />
        <span>Allowed {plural} for this agent</span>
      </div>
    );
  }

  if (outcome.choice === "deny") {
    return (
      <div className="perm-outcome">
        <X size={14} aria-hidden="true" style={{ color: "var(--fg-danger)", flex: "none" }} />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          Denied · <code>{outcome.title}</code>
        </span>
      </div>
    );
  }

  return (
    <div className="perm-outcome">
      <Check size={14} aria-hidden="true" style={{ color: "var(--fg-success)", flex: "none" }} />
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        Allowed once · <code>{outcome.title}</code>
      </span>
    </div>
  );
}
