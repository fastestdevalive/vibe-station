import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useEventTargets, usePortalRoot } from "@/context/DemoEnv";
import { useIsMobile } from "@/hooks/useIsMobile";
import "@/components/chat/subagent.css";

/** A list opened from the agent bar, under its trigger. A bottom sheet on phones. */
export function BarMenu({
  anchor,
  label,
  caption,
  trigger,
  align,
  children,
  onClose,
}: {
  anchor: DOMRect;
  label: string;
  caption: ReactNode;
  /** Selector of the button that toggles the menu itself. */
  trigger: string;
  align: "left" | "right";
  children: ReactNode;
  onClose: (refocus: boolean) => void;
}) {
  const portalRoot = usePortalRoot();
  const { doc } = useEventTargets();
  const phone = useIsMobile();
  const ref = useRef<HTMLDivElement>(null);
  const items = () => Array.from(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
  useEffect(() => items()[0]?.focus(), []);
  useEffect(() => {
    const onDown = (e: Event) => {
      const t = e.target as HTMLElement;
      if (!ref.current?.contains(t) && !t.closest?.(trigger)) onClose(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose(true);
    };
    doc.addEventListener("pointerdown", onDown, true);
    doc.addEventListener("keydown", onKey, true);
    return () => {
      doc.removeEventListener("pointerdown", onDown, true);
      doc.removeEventListener("keydown", onKey, true);
    };
  }, [doc, onClose, trigger]);
  const x =
    align === "right"
      ? { right: Math.max(8, window.innerWidth - anchor.right) }
      : { left: Math.max(8, Math.min(anchor.left, window.innerWidth - 368)) };
  return createPortal(
    <>
      {phone ? <div className="agent-bar-menu__scrim" onClick={() => onClose(false)} /> : null}
      <div
        ref={ref}
        className={`agent-bar-menu${phone ? " agent-bar-menu--sheet" : ""}`}
        role="menu"
        aria-label={label}
        style={phone ? undefined : { top: anchor.bottom + 4, ...x }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const all = items();
          const at = all.indexOf(e.target as HTMLElement);
          all[(at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
        }}
      >
        <div className="agent-bar-menu__caption">{caption}</div>
        {children}
      </div>
    </>,
    portalRoot,
  );
}
