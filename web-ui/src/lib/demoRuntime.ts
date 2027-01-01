/**
 * Non-React seams of the website's inline demos (inline-demos Decisions 4 and 8). The website mounts the
 * REAL app several times in one page (m1, m2, m3 in turn); every singleton the app keeps at module level
 * must therefore be returned to its freshly-imported state before the next mount.
 */
import { useDevicesStore } from "@/store/devicesStore";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { resetRefStore, useRefStore } from "./links/refStore";
import { useSwitchNotices } from "@/components/accounts/useAccountSwitch";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { useDetailsStore } from "@/components/details/detailsStore";
import { useVcsCacheStore, resetVcsCache } from "@/components/vcs/vcsCacheStore";
import { resetVcsRevalidation } from "@/components/vcs/useVcsCommits";
import { useCommentStore } from "@/components/comments/data/useCommentStore";
import { useCommentsListStore } from "@/components/comments/data/useCommentsListStore";
import { useUnfinishedStore } from "@/components/comments/data/unfinished";
import { useWorkspaceStore, __resetForDemo as resetWorkspaceModule } from "@/hooks/useStore";
import { useAgentPanes } from "@/components/layout/agentPanes";
import { useServerStore } from "@/hooks/useServerStore";
import { useTaskStore } from "@/hooks/useTaskStore";
import { useModesStore, __resetForDemo as resetModes } from "@/store/modesStore";
import { useGlobalDraftStore } from "@/store/globalDraftStore";
import { useThemeStore, DEFAULT_FONT } from "@/hooks/useThemeStore";
import { useResetProgress } from "@/hooks/useResetProgress";
import { usePaneDialogs } from "@/hooks/usePaneDialogs";
import { useLimitsStore, __resetLimitsBootForTests as resetLimits } from "@/hooks/useLimits";
import { useMcpStore, __resetMcpBootForTests as resetMcp } from "@/components/mcp/useMcp";
import { useBulkWorktrees } from "@/components/bulk-worktrees/useBulkWorktrees";
import { useScheduleDevOverride } from "@/components/schedule/scheduleDevOverride";
import { __resetForDemo as resetBulkRunner } from "@/components/bulk-worktrees/useBulkWorktreeActions";
import { __resetForDemo as resetSessionReset } from "@/hooks/useSessionReset";
import { useMarkdownStyleStore, __resetForDemo as resetMarkdownStyle, reapplyMarkdownStyle } from "@/hooks/useMarkdownStyle";
import { __resetForDemo as resetTheme } from "@/hooks/useTheme";
import { __resetForDemo as resetServerSync } from "@/hooks/useServerSync";
import { __resetForDemo as resetDiffViews } from "@/preview/diffViewRegistry";
import { __resetForDemo as resetTabsStrip } from "@/components/layout/TabsStrip";
import * as chatSnapshotCache from "@/hooks/chatSnapshotCache";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import { useScopePickerStore } from "@/components/background/scopePickerStore";
import { useDashboardLayoutStore, resetDashboardLayoutStore } from "@/store/dashboardLayoutStore";
import { usePermissionsStore } from "@/store/permissionsStore";
import { defaultThemeId } from "@/theme/registry";
import { useBrowserLayerStore } from "@/store/browserLayerStore";
import { usePageOpenerStore } from "@/components/browser/comments/pageCommentStore";
import { useBaseLayoutStore, _resetBaseLayouts } from "@/store/baseLayoutStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useVibesStore } from "@/store/vibesStore";
import { useFoldersStore } from "@/store/foldersStore";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { usePaneFlash } from "@/lib/paneFlash";
import { useMapViewStore } from "@/store/mapViewStore";

export { setThemeRoot, getThemeRoot, setStyleHost, getStyleHost } from "./demoRoots";

/** Every zustand store of the app (a unit test asserts this equals the `= create<` stores in src). */
export const APP_STORES = [
  useWorkspaceStore,
  useServerStore,
  useAgentPanes,
  useModesStore,
  useGlobalDraftStore,
  useThemeStore,
  useMarkdownStyleStore,
  useResetProgress,
  usePaneDialogs,
  useLimitsStore,
  useMcpStore,
  useBulkWorktrees,
  useTaskStore,
  useScheduleDevOverride,
  useArtifactsStore,
  useCommentStore,
  useCommentsListStore,
  useUnfinishedStore,
  useUpdateStore,
  useDetailsStore,
  useVcsCacheStore,
  useSwitchNotices,
  useScopePickerStore,
  useDashboardLayoutStore,
  usePermissionsStore,
  useRefStore,
  useBaseLayoutStore,
  useSpacesStore,
  useVibesStore,
  useFoldersStore,
  useToolsBaseStore,
  useBrowserLayerStore,
  usePageOpenerStore,
  useDevicesStore,
  useDeviceUiStore,
  usePaneFlash,
  useMapViewStore,
] as const;

/** Return every module-level singleton to its freshly-imported state (persisted stores re-read the storage). */
export function resetAppSingletons(): void {
  resetRefStore();
  _resetBaseLayouts();
  resetMarkdownStyle();
  resetTheme();
  resetModes();
  resetServerSync();
  resetDiffViews();
  resetTabsStrip();
  resetSessionReset();
  resetLimits();
  resetMcp();
  resetBulkRunner();
  resetWorkspaceModule();
  chatSnapshotCache.clear();
  resetVcsRevalidation();
  resetVcsCache();
  resetDashboardLayoutStore();
  // zustand `persist` writes through on every `setState` — resetting would overwrite the freshly seeded
  // storage with the initial state. Snapshot the persisted keys first and put them back before rehydrating.
  const persistedKeys = [useWorkspaceStore, useGlobalDraftStore].map((st) => st.persist.getOptions().name as string);
  const snapshot = persistedKeys.map((k) => [k, localStorage.getItem(k)] as const);
  for (const store of APP_STORES) {
    (store as { setState(s: unknown, replace: boolean): void; getInitialState(): unknown }).setState(
      (store as { getInitialState(): unknown }).getInitialState(),
      true,
    );
  }
  for (const [k, v] of snapshot) {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  }
  // persisted stores hydrate from the (freshly seeded) storage
  void useWorkspaceStore.persist.rehydrate();
  void useGlobalDraftStore.persist.rehydrate();
  // the (new) theme root starts from the default attributes; useTheme's boot then applies the cached/server value
  useThemeStore.getState().setThemeId(defaultThemeId);
  useThemeStore.getState().setFont(DEFAULT_FONT);
  reapplyMarkdownStyle();
}
