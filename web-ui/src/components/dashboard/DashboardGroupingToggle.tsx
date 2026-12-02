import { useRef, type KeyboardEvent } from "react";
import type { DashboardGrouping } from "@/api/types";
import "./dashboard.css";

interface DashboardGroupingToggleProps {
  value: DashboardGrouping;
  onChange: (g: DashboardGrouping) => void;
  disabled?: boolean;
}

const OPTIONS: { value: DashboardGrouping; label: string }[] = [
  { value: "worktrees", label: "Worktrees" },
  { value: "agents", label: "Agents" },
];

/** Segmented "Worktrees | Agents" radiogroup for the dashboard grouping. Roving tabindex + arrow keys. */
export function DashboardGroupingToggle({ value, onChange, disabled }: DashboardGroupingToggleProps) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return;
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (index + 1) % OPTIONS.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (index - 1 + OPTIONS.length) % OPTIONS.length;
    if (next < 0) return;
    e.preventDefault();
    const target = OPTIONS[next]!;
    onChange(target.value);
    refs.current[target.value]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label="Group dashboard by"
      aria-disabled={disabled || undefined}
      className="dash-grouping"
      data-disabled={disabled ? "true" : undefined}
    >
      {OPTIONS.map((opt, i) => {
        const checked = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              refs.current[opt.value] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            disabled={disabled}
            className={`dash-grouping__seg${checked ? " dash-grouping__seg--on" : ""}`}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
