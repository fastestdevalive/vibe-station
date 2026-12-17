import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ListFilter } from "lucide-react";
import { useDemoEnv, useEventTargets, usePortalRoot, useViewportWidth } from "@/context/DemoEnv";
import { clampPopupPosition } from "@/lib/popupPosition";
import "./dashboard.css";

const MENU_WIDTH = 200;
const ITEM_HEIGHT = 34;

/**
 * The dashboard "Filter" button: one "Show direct agents" checkbox. Home passes its own flag
 * (`hideDirectAgentsOnHome`), a project dashboard passes that project's (`hiddenDirectAgentProjects`);
 * the two never touch each other and the menu never lists projects.
 */
export function DashboardFilterMenu({
  showDirectAgents,
  onShowDirectAgentsChange,
  disabled = false,
  disabledTitle,
}: {
  showDirectAgents: boolean;
  onShowDirectAgentsChange: (show: boolean) => void;
  /** The setting can't be saved right now (offline, or the layout hasn't loaded). */
  disabled?: boolean;
  disabledTitle?: string;
}) {
  const menuHeight = 10 + ITEM_HEIGHT;
  const { doc } = useEventTargets();
  const portalRoot = usePortalRoot();
  const envWidth = useViewportWidth();
  const envHeight = useDemoEnv().viewport?.h ?? (typeof window !== "undefined" ? window.innerHeight : 800);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [menuRect, setMenuRect] = useState<DOMRect | null>(null);
  const open = menuRect != null;

  useEffect(() => {
    if (!open) return undefined;
    panelRef.current?.querySelector<HTMLElement>("button")?.focus();
    function onPointerDown(ev: Event) {
      const t = ev.target as Node;
      if (panelRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      setMenuRect(null);
    }
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== "Escape" && ev.key !== "Tab") return;
      setMenuRect(null);
      if (ev.key === "Escape") triggerRef.current?.focus();
    }
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("keydown", onKey);
    return () => {
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("keydown", onKey);
    };
  }, [open, doc]);

  const filtering = !showDirectAgents;
  const label = filtering ? "Filter (direct agents hidden)" : "Filter";
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`icon-btn dash-filter-btn${filtering ? " dash-filter-btn--on" : ""}`}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setMenuRect((r) => (r ? null : rect));
        }}
      >
        <ListFilter size={16} />
      </button>
      {menuRect
        ? createPortal(
            <div
              ref={panelRef}
              className="menu-pop wt-menu-pop--portal"
              role="menu"
              aria-label="Filter"
              style={{
                position: "fixed",
                ...clampPopupPosition(menuRect, MENU_WIDTH, menuHeight, envWidth, envHeight),
                minWidth: MENU_WIDTH,
                maxHeight: envHeight - 16,
                overflowY: "auto",
                zIndex: 4000,
              }}
            >
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showDirectAgents}
                aria-disabled={disabled || undefined}
                title={disabled ? disabledTitle : undefined}
                className="menu-pop__item menu-pop__item--check"
                onClick={() => {
                  if (!disabled) onShowDirectAgentsChange(!showDirectAgents);
                }}
              >
                <span className="menu-pop__check" aria-hidden>
                  {showDirectAgents ? <Check size={13} strokeWidth={2.5} /> : null}
                </span>
                Show direct agents
              </button>
            </div>,
            portalRoot,
          )
        : null}
    </>
  );
}
