import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { Vibe } from "@/api/types";
import { ToolPanel } from "@/components/layout/ToolPanel";
import { useWorkspaceStore } from "@/hooks/useStore";

/** Phones have no tools pane beside a Vibe: its files and artifacts open full screen over the Vibe page. */
export function VibeFilesOverlay({ api, vibe, onClose }: { api: ApiInstance; vibe: Vibe; onClose: () => void }) {
  // Open on the list (it may have been closed in another place), stacked above the preview: a phone has no
  // room for both side by side.
  useEffect(() => {
    const s = useWorkspaceStore.getState();
    const listWasShown = s.fileTreeVisible;
    if (!listWasShown) s.toggleFileTree();
    s.setMasterDetailVertical(vibe.id, true);
    // The list's visibility is shared by every place: leave it as it was found.
    return () => {
      const now = useWorkspaceStore.getState();
      if (now.fileTreeVisible !== listWasShown) now.toggleFileTree();
    };
  }, [vibe.id]);

  // Inside `.app-shell`, where the layout size tokens are declared. On a reload it is not in the DOM during render.
  const [host, setHost] = useState<Element | null>(null);
  useLayoutEffect(() => {
    // Before the pane first paints, or it would read the previous place's open file.
    useWorkspaceStore.getState().setActiveVibeContext(vibe.id);
    setHost(document.querySelector(".app-shell") ?? document.body);
  }, [vibe.id]);

  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => backRef.current?.focus({ preventScroll: true }), [host]);

  // On `window`, since focus falls to `<body>` after a full-screen image or a tap on plain content. Layers above
  // stop Escape in the capture phase; the tools pane takes it (`preventDefault`) to close a list or a popup.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!host) return null;

  return createPortal(
    <div
      className="vibe-browse"
      role="dialog"
      aria-modal="true"
      aria-label={`Files of ${vibe.name}`}
    >
      <div className="vibe-browse__head">
        <button ref={backRef} type="button" className="tab tab--icon tool-bar-btn" aria-label="Back to the Vibe" onClick={onClose}>
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        <span className="vibe-browse__title">{vibe.name}</span>
      </div>
      <div className="vibe-browse__body">
        <ToolPanel api={api} worktreeId={vibe.id} scope="vibe" hidePanelControls />
      </div>
    </div>,
    host,
  );
}
