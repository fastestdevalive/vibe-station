import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import { useDemoEnv, useEventTargets, usePortalRoot, useViewportWidth } from "@/context/DemoEnv";
import { useMenuFocus } from "@/hooks/useMenuFocus";
import { clampPopupPosition } from "@/lib/popupPosition";

interface PopupMenuProps {
  rect: DOMRect;
  label: string;
  /** `data-*` names marking the panel and its triggers (clicks on either do not close it). */
  panelAttr: string;
  triggerAttr?: string;
  width?: number;
  height?: number;
  onClose: () => void;
  children: ReactNode;
}

/** A portalled row menu anchored at its trigger, clamped to the viewport. */
export function PopupMenu({ rect, label, panelAttr, triggerAttr, width = 160, height = 165, onClose, children }: PopupMenuProps) {
  const portalRoot = usePortalRoot();
  const { doc } = useEventTargets();
  const envWidth = useViewportWidth();
  const demoEnv = useDemoEnv();
  const envHeight = demoEnv.viewport?.h ?? (typeof window !== "undefined" ? window.innerHeight : 800);
  const close = useRef(onClose);
  close.current = onClose;
  const { ref: panel, onKeyDown, restoreFocus } = useMenuFocus();
  const restore = useRef(restoreFocus);
  restore.current = restoreFocus;

  useEffect(() => {
    let remove: (() => void) | undefined;
    // Attached after the opening click, which would otherwise close it at once.
    const timer = window.setTimeout(() => {
      const onDocClick = (ev: MouseEvent) => {
        // The path is fixed at dispatch: a sub-view button or a backdrop removed before this still counts.
        const inside = ev
          .composedPath()
          .some((n) => n instanceof Element && (n.hasAttribute(panelAttr) || (!!triggerAttr && n.hasAttribute(triggerAttr))));
        if (inside) return;
        close.current();
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape") return;
        if (panel.current?.contains(document.activeElement)) restore.current();
        close.current();
      };
      doc.addEventListener("click", onDocClick);
      doc.addEventListener("keydown", onKey);
      remove = () => {
        doc.removeEventListener("click", onDocClick);
        doc.removeEventListener("keydown", onKey);
      };
    }, 0);
    return () => {
      window.clearTimeout(timer);
      remove?.();
    };
  }, [doc, panelAttr, triggerAttr, panel]);

  const at = clampPopupPosition(rect, width, height, envWidth, envHeight);
  return createPortal(
    <div
      ref={(node) => {
        (panel as { current: HTMLDivElement | null }).current = node;
        if (!node) return;
        const box = node.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) return;
        const adjusted = clampPopupPosition(rect, box.width, box.height, envWidth, envHeight);
        node.style.top = `${adjusted.top}px`;
        node.style.left = `${adjusted.left}px`;
      }}
      className="menu-pop wt-menu-pop--portal"
      onKeyDown={(e) => {
        // Portalled, but React still bubbles to the sidebar's row navigation.
        e.stopPropagation();
        onKeyDown(e);
        if (e.key === "Escape") close.current();
      }}
      {...{ [panelAttr]: true }}
      role="menu"
      aria-label={label}
      style={{ position: "fixed", top: at.top, left: at.left, minWidth: width, maxHeight: Math.max(80, envHeight - 16), overflowY: "auto", zIndex: 4000 }}
    >
      {children}
    </div>,
    portalRoot,
  );
}

export function MenuItem({
  icon,
  hint,
  submenu,
  danger,
  checked,
  disabled,
  dividerBefore,
  onClick,
  children,
}: {
  icon?: ReactNode;
  hint?: string;
  /** Opens a second level: a chevron at the right end. */
  submenu?: boolean;
  danger?: boolean;
  /** Present = a checkable item. */
  checked?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <>
      {dividerBefore ? <div className="sb-menu__sep" role="separator" /> : null}
      <button
        type="button"
        role={checked === undefined ? "menuitem" : "menuitemcheckbox"}
        aria-checked={checked}
        disabled={disabled}
        className={danger ? "menu-pop__item menu-pop__item--danger" : `menu-pop__item${icon ? " menu-pop__item--icon" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
      >
        {icon}
        {checked !== undefined ? <span className="sb-menu__check" aria-hidden>{checked ? "✓" : ""}</span> : null}
        {children}
        {hint ? <span className="sb-menu__hint">{hint}</span> : null}
        {submenu ? <ChevronRight size={12} className="sb-menu__chevron" aria-hidden /> : null}
      </button>
    </>
  );
}
