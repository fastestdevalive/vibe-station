/** Show an HTML report rendered: a tab in the splits (never a diff), or the Files tool on a phone. */
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import type { FileScope } from "@/api/types";
import { MOBILE_QUERY } from "@/hooks/useIsMobile";
import { useWorkspaceStore } from "@/hooks/useStore";
import { artifactTab, fileTab } from "@/lib/baseLayout";
import { openContent } from "@/lib/openContent";
import { isSplitContent, showFilesTool } from "@/lib/toolsPaneView";

/** The listed artifact a report opens as, if any. */
export function reportRow(contextId: string, path: string) {
  return useArtifactsStore
    .getState()
    .byScope[contextId]?.rows.find((r) => r.state === "ok" && (r.path === path || r.displayPath === path));
}

/**
 * `path` is scope-relative, or absolute for an artifact outside the repo. A listed artifact opens as its artifact
 * tab, so it never gets a second tab.
 */
export function openReport(contextId: string, path: string, scope: FileScope, intent?: "agent"): void {
  const store = useWorkspaceStore.getState();
  const row = reportRow(contextId, path);
  // The preview of an artifact tab knows an in-repo file by its relative path.
  const shown = row ? (row.inRepo ? row.displayPath : row.path) : path;
  store.requestRender(contextId, shown);
  if (!isSplitContent()) {
    store.openFileTabNew(contextId, shown, { scope });
    showFilesTool();
    // A narrow screen has no room for the report beside the list.
    if (window.matchMedia?.(MOBILE_QUERY).matches) store.closeFilesLeftPane(contextId);
    return;
  }
  const checkout = { kind: scope, id: contextId };
  openContent(row ? artifactTab(checkout, row.id) : fileTab(checkout, path), { pin: true, agent: intent === "agent" });
}
