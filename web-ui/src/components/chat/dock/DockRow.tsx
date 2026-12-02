import { useState, type JSX, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useChatDock } from "./dockContext";
import "./dock.css";

/** Dock rows (Decision 8): plan, subagents and queued only. Tasks/scheduled live elsewhere. */
export type DockRowId = "plan" | "subagents" | "queued";

export interface DockRowProps {
  id: DockRowId;
  className?: string; // Track B keeps "chat-queued-tray" / "chat-subagent-row"
  icon?: ReactNode; // 14px mark slot
  /** Visible row title ("Plan", "Subagents", "Queued"). */
  title?: string;
  /** Fixed 14px slot right after the title (plan progress ring/check); vertically centred with icon + title. */
  mark?: ReactNode;
  label: ReactNode; // one line, ellipsis, dir="auto"; NO interactive elements inside
  count?: ReactNode; // right edge ("3 of 7", "2 queued")
  ariaLabel: string; // accessible name of the row button (aria-expanded set by DockRow)
  trailing?: ReactNode; // OUTSIDE the row button (Dismiss)
  actions?: ReactNode; // open-list header controls
  children?: ReactNode; // open list body, rendered only while open (max 280px / 40% of pane)
  /**
   * Custom bar content in place of the single row button (subagents: chips + `+N`). The head then
   * is a `div`; the caller owns the controls inside it and wires `toggle`/`open` into its `+N`.
   * A mouse click on empty bar space toggles the list (when there is one).
   */
  renderHead?: (s: { open: boolean; toggle: () => void }) => ReactNode;
  /** false: the bar is not a control (nothing to open): no hover, press or chevron. Default true. */
  interactive?: boolean;
  /** Render the open list even though `children` is null (caller decides; default derives from children). */
  hasList?: boolean;
}

/** One dock row: a button that opens a list. Works without a `ChatDock` provider (own open state). */
export function DockRow(props: DockRowProps): JSX.Element | null {
  const { id, className, icon, title, mark, label, count, ariaLabel, trailing, actions, children, renderHead, interactive = true } = props;
  const dock = useChatDock();
  const [ownOpen, setOwnOpen] = useState(false);
  const open = dock ? dock.openId === id : ownOpen;
  const toggle = () => {
    if (dock) dock.setOpenId(open ? null : id);
    else setOwnOpen(!open);
  };
  const hasList = props.hasList ?? (children != null || actions != null);
  const list =
    open && hasList ? (
      <div className="chat-dock-row__list" data-dock-list={id}>
        {actions != null && <div className="chat-dock-row__actions">{actions}</div>}
        {children}
      </div>
    ) : null;
  return (
    <div
      className={["chat-dock-row", className].filter(Boolean).join(" ")}
      data-dock-row={id}
      data-open={open ? "true" : "false"}
    >
      <div
        className="chat-dock-row__head"
        data-interactive={interactive && hasList ? "true" : "false"}
        data-custom-head={renderHead ? "true" : undefined}
        {...(renderHead
          ? {
              role: "group",
              "aria-label": ariaLabel,
              // Mouse only (one tab stop): empty bar space does what `+N` does.
              onClick: (e: ReactMouseEvent<HTMLDivElement>) => {
                if (!hasList || !interactive || e.detail === 0) return;
                if ((e.target as HTMLElement).closest("button, [role=button], a")) return;
                toggle();
              },
            }
          : {})}
      >
        {renderHead ? (
          <>
            {icon != null && <span className="chat-dock-row__icon">{icon}</span>}
            {title != null && <span className="chat-dock-row__title">{title}</span>}
            {renderHead({ open, toggle })}
            {count != null && <span className="chat-dock-row__count">{count}</span>}
          </>
        ) : (
          <button
            type="button"
            className="chat-dock-row__button"
            aria-label={ariaLabel}
            aria-expanded={open}
            onClick={toggle}
          >
            {icon != null && <span className="chat-dock-row__icon">{icon}</span>}
            {title != null && <span className="chat-dock-row__title">{title}</span>}
            {mark != null && <span className="chat-dock-row__mark">{mark}</span>}
            <span className="chat-dock-row__label" dir="auto">{label}</span>
            {count != null && <span className="chat-dock-row__count">{count}</span>}
          </button>
        )}
        {trailing}
        {/* ONE chevron slot for every row (plain and custom head): the last child of the head, fixed width,
            so it sits at the same x whatever count / Dismiss / chips the row carries. Mouse-only; the row
            button (or `+N`) is the keyboard control. Empty when the row has no list. */}
        <span
          className="chat-dock-row__chevron"
          data-dock-chevron={id}
          aria-hidden
          onClick={hasList && interactive ? toggle : undefined}
        >
          {hasList && <ChevronRight size={14} />}
        </span>
      </div>
      {list}
    </div>
  );
}
