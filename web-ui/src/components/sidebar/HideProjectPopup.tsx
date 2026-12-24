import { createPortal } from "react-dom";
import type { Project } from "@/api/types";
import { useDemoEnv, usePortalRoot, useViewportWidth } from "@/context/DemoEnv";
import { clampPopupPosition } from "@/lib/popupPosition";

/** The inline "Archive project?" confirmation, anchored where the menu was. */
export function HideProjectPopup({
  pendingHideProject,
  onCancel,
  onConfirm,
}: {
  pendingHideProject: { project: Project; rect: DOMRect };
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const envWidth = useViewportWidth();
  const demoEnv = useDemoEnv();
  const envHeight = demoEnv.viewport?.h ?? (typeof window !== "undefined" ? window.innerHeight : 768);
  const portalRoot = usePortalRoot();
  const popupWidth = 240;
  const popupHeight = 135;
  const { top, left } = clampPopupPosition(
    pendingHideProject.rect,
    popupWidth,
    popupHeight,
    envWidth,
    envHeight,
  );

  return createPortal(
    <div
      ref={(node) => {
        if (!node) return;
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const adjusted = clampPopupPosition(
            pendingHideProject.rect,
            rect.width,
            rect.height,
            envWidth,
            envHeight,
          );
          node.style.top = `${adjusted.top}px`;
          node.style.left = `${adjusted.left}px`;
        }
      }}
      className="menu-pop"
      data-hide-project-popup
      role="dialog"
      aria-modal="true"
      aria-label="Archive project?"
      style={{
        position: "fixed",
        top,
        left,
        width: popupWidth,
        maxHeight: Math.max(80, envHeight - 16),
        overflowY: "auto",
        padding: "var(--space-3)",
        zIndex: 4000,
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-2)",
        boxShadow: "var(--shadow-lg, var(--shadow-md))",
      }}
    >
      <div
        style={{
          fontSize: "var(--font-size-sm)",
          fontWeight: "var(--font-weight-medium)",
          color: "var(--fg-primary)",
        }}
      >
        Archive project?
      </div>
      <div
        style={{
          fontSize: "var(--font-size-xs)",
          color: "var(--fg-secondary)",
          lineHeight: 1.4,
        }}
      >
        {`Archive “${pendingHideProject.project.name}”? Archived projects can be managed in settings later.`}
      </div>
      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          gap: "var(--space-2)",
          marginTop: "var(--space-1)",
        }}
      >
        <button
          type="button"
          onClick={() => onCancel()}
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "var(--space-1) var(--space-2-5, 10px)",
            fontSize: "var(--font-size-xs)",
            borderRadius: "var(--radius-md)",
            border: "var(--border-width) solid var(--border-default)",
            background: "transparent",
            color: "var(--fg-primary)",
            cursor: "pointer",
            width: "auto",
            textAlign: "center",
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onConfirm()}
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "var(--space-1) var(--space-2-5, 10px)",
            fontSize: "var(--font-size-xs)",
            borderRadius: "var(--radius-md)",
            border: "var(--border-width) solid var(--destructive)",
            background: "transparent",
            color: "var(--destructive)",
            cursor: "pointer",
            width: "auto",
            textAlign: "center",
          }}
        >
          Archive
        </button>
      </div>
    </div>,
    portalRoot,
  );
}
