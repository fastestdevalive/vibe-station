import { createContext, useContext } from "react";
import { NO_TOOLS_MOTION, type ToolsMotionView } from "@/components/layout/toolsPaneMachine";

/** The axis along which `Layout` sizes the tools pane: its width beside the agent, its height above it. */
export type ToolsFitAxis = "w" | "h";

/**
 * `Layout` -> the active tools pane: "the tools pane may fit what it shows". `axis` is non-null only while the tools
 * pane is in the classic split (not fullscreen, not a canvas tile). The one `ToolPanel` that owns the window reports
 * the pixels it needs along that axis (`report`), or `null` for "use the user's split". Layout is the only owner of
 * the tools Panel's size; it applies the fit as a style override, so the user's persisted split is never rewritten.
 */
export interface ToolsFitValue {
  axis: ToolsFitAxis | null;
  report: (px: number | null) => void;
  /** The window tools pane's running motion (`toolsPaneMachine`): only the window's ToolPanel applies it. */
  motion: ToolsMotionView;
  /** A resize drag inside the pane starts / ends (the machine snaps everything while it runs). */
  onDrag: (on: boolean) => void;
}

const NONE: ToolsFitValue = { axis: null, report: () => {}, motion: NO_TOOLS_MOTION, onDrag: () => {} };

export const ToolsFitContext = createContext<ToolsFitValue>(NONE);

export function useToolsFit(): ToolsFitValue {
  return useContext(ToolsFitContext);
}
