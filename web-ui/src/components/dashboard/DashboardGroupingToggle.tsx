import { useRef, type KeyboardEvent } from "react";
import type { DashboardGrouping } from "@/api/types";
import "./dashboard.css";

interface DashboardGroupingToggleProps {
  value: DashboardGrouping;
  onChange: (g: DashboardGrouping) => void;
  disabled?: boolean;
  /** Tooltip shown while disabled (e.g. "Offline"). */
  disabledTitle?: string;
  variant?: "home" | "project";
}

/** Segmented radiogroup for the dashboard grouping. Roving tabindex + arrow keys. */
export function DashboardGroupingToggle({
  value,
  onChange,
  disabled,
  disabledTitle,
  variant = "home",
}: DashboardGroupingToggleProps) {
  const title = disabled ? disabledTitle : undefined;
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const options: { value: DashboardGrouping; label: string }[] = [
    { value: "worktrees", label: variant === "home" ? "Projects & worktrees" : "Worktrees" },
    { value: "agents", label: "Agents" },
  ];

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return;
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (index + 1) % options.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (index - 1 + options.length) % options.length;
    if (next < 0) return;
    e.preventDefault();
    const target = options[next]!;
    onChange(target.value);
    refs.current[target.value]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label="Group dashboard by"
      aria-disabled={disabled || undefined}
      className="dash-grouping"
      title={title}
      data-disabled={disabled ? "true" : undefined}
    >
      {options.map((opt, i) => {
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
            title={title}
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
