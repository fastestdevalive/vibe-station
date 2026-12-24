/** A shell terminal's right-click menu: "Terminate terminal…", with a confirm (FAQ). */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { useEventTargets, usePortalRoot } from "@/context/DemoEnv";
import { TerminateTerminalDialog } from "./TerminateTerminalDialog";

export function TerminalContextMenu({
  api,
  session,
  at,
  onClose,
}: {
  api: ApiInstance;
  session: Session;
  at: { x: number; y: number };
  onClose: () => void;
}) {
  const portalRoot = usePortalRoot();
  const { doc } = useEventTargets();
  const [asking, setAsking] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (asking) return undefined;
    ref.current?.querySelector("button")?.focus();
    const onDown = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    doc.addEventListener("pointerdown", onDown, true);
    doc.addEventListener("keydown", onKey, true);
    return () => {
      doc.removeEventListener("pointerdown", onDown, true);
      doc.removeEventListener("keydown", onKey, true);
    };
  }, [asking, doc, onClose]);

  if (asking) return <TerminateTerminalDialog api={api} sessionId={session.id} onClose={onClose} />;
  return createPortal(
    <div
      ref={ref}
      className="agent-bar-menu terminal-ctx-menu"
      role="menu"
      aria-label="Terminal"
      style={{ left: at.x, top: at.y }}
    >
      <button type="button" role="menuitem" className="agent-bar-menu__row" onClick={() => setAsking(true)}>
        Terminate terminal…
      </button>
    </div>,
    portalRoot,
  );
}
