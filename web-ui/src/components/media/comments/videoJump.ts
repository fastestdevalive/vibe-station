import { registerSurfaceKind } from "@/components/comments/surface";
import { checkoutOf, withoutStoreFileOpen } from "@/hooks/contentBridge";
import { useWorkspaceStore } from "@/hooks/useStore";
import { fileTab } from "@/lib/baseLayout";
import { openContent } from "@/lib/openContent";
import { isSplitContent, showFilesTool } from "@/lib/toolsPaneView";

/**
 * How a comment card reaches a video. Imported by the workspace route, so it works before any video was shown.
 * A video opens in its file tab, also when the comment was made on it in a chat; the tab seeks and selects.
 */
registerSurfaceKind("video", {
  open: (t) => {
    // Splits: open the plain file tab ourselves, also in diff mode or when it is already open behind another tab.
    withoutStoreFileOpen(() => useWorkspaceStore.getState().openFileTabNew(t.scopeId, t.key));
    if (isSplitContent()) openContent(fileTab(checkoutOf(t.scopeId), t.key, { preview: true }), { pin: false });
    showFilesTool();
  },
});
