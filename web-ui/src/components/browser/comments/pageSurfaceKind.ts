/** How the rest of the app reaches and names page threads (composer rows, chat cards). */
import { pageKeyOf } from "./pageSurfaceData";
import { registerSurfaceKind } from "@/components/comments/surface";
import { useWorkspaceStore } from "@/hooks/useStore";
import { currentUrl } from "@/lib/browserNav";
import { openReport } from "@/lib/openReport";

registerSurfaceKind("page", {
  /** The dev page in the browser, or (its key being a file) the rendered report. */
  open(t) {
    if (!pageKeyOf(t.key)) {
      openReport(t.scopeId, t.key, t.scopeKind === "project" ? "project" : "worktree");
      return;
    }
    const store = useWorkspaceStore.getState();
    // A tab already on the page (with its query or hash) is shown as it is.
    const open = Object.values(store.browserByContext).map(currentUrl).find((url) => pageKeyOf(url) === t.key);
    store.openBrowserUrl(open ?? t.key, t.scopeId);
  },
  /** `localhost:5199/settings`, or a report's file name. */
  name({ key }) {
    if (!pageKeyOf(key)) return key.slice(key.lastIndexOf("/") + 1);
    const { host, pathname } = new URL(key);
    return pathname === "/" ? host : `${host}${pathname}`;
  },
});
