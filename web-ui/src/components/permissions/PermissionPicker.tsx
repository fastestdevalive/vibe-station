import type { PermissionChoice } from "@/api/types";

export interface PermissionPickerProps {
  value: PermissionChoice;
  inheritLabel: string;
  inheritDetail?: string;
  disabled?: boolean;
  onChange: (choice: PermissionChoice) => void;
}

export function PermissionPicker({
  value,
  inheritLabel,
  inheritDetail,
  disabled = false,
  onChange,
}: PermissionPickerProps) {
  const options: {
    id: PermissionChoice;
    label: string;
    detail?: string;
  }[] = [
    {
      id: "inherit",
      label: inheritLabel,
      detail: inheritDetail,
    },
    {
      id: "ask",
      label: "Ask",
      detail: "Agents ask before commands, edits and fetches",
    },
    {
      id: "auto_approve",
      label: "Auto-approve",
      detail: "Everything runs without asking",
    },
  ];

  return (
    <div className="perm-picker" role="radiogroup" aria-label="Permissions">
      {options.map((opt) => {
        const checked = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            disabled={disabled}
            className={`perm-opt${checked ? " perm-opt--active" : ""}`}
            onClick={() => onChange(opt.id)}
          >
            <span className={`perm-rad${checked ? " perm-rad--on" : ""}`} aria-hidden="true" />
            <span>
              {opt.label}
              {opt.detail ? <span className="perm-opt__sub">{opt.detail}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
