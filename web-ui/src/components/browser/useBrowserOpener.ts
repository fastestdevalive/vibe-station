/** Carries out the opening rules (`lib/openBrowser.ts`) on the base on screen. */
import { useEffect, type RefObject } from "react";
import { checkoutOf } from "@/hooks/contentBridge";
import { useWorkspaceStore } from "@/hooks/useStore";
import {
  addTab,
  browserTab,
  groupOfTab,
  newGroupId,
  splitGroup,
  type BaseRef,
  type BrowserTab,
  type LayoutOp,
} from "@/lib/baseLayout";
import { currentUrl, openEntry, revisitNav } from "@/lib/browserNav";
import { canSplit } from "@/lib/fitTree";
import {
  opensBehind,
  planBlankTab,
  planBrowserOpen,
  registerBrowserOpener,
  type BrowserOpenIntent,
} from "@/lib/openBrowser";
import { activeTabOf, focusedGroupId, getBaseView, getBaseWindow, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useBrowserLayerStore } from "@/store/browserLayerStore";

const urlOf = (tabId: string) => currentUrl(useWorkspaceStore.getState().browserByContext[tabId]);

/** An agent's page is loaded even when it stays behind, and never moves the focus. */
export function showForAgent(base: BaseRef, tabId: string): void {
  useBrowserLayerStore.getState().requestLoad(tabId);
  const view = getBaseView(base);
  if (!view) return;
  const win = getBaseWindow(base);
  const focused = focusedGroupId(view, win);
  const inFocused = groupOfTab(view, tabId) === focused;
  if (!opensBehind(inFocused, activeTabOf(view, win, focused)?.kind)) {
    useBaseLayoutStore.getState().activateTab(base, tabId, { quiet: true });
  }
}

export function useBrowserOpener(base: BaseRef, size: RefObject<{ w: number; h: number }>): void {
  useEffect(() => {
    const store = () => useBaseLayoutStore.getState();
    const navigate = (tabId: string, url: string) =>
      useWorkspaceStore.getState().updateBrowserNav(tabId, (n) => openEntry(n, url));

    /** Show a tab the way `intent` allows. */
    const show = (tabId: string, intent: BrowserOpenIntent) => {
      if (intent === "agent") return showForAgent(base, tabId);
      useBrowserLayerStore.getState().requestLoad(tabId);
      if (getBaseView(base)) store().activateTab(base, tabId);
    };

    const add = (tab: BrowserTab, groupId: string, split: boolean, intent: BrowserOpenIntent) => {
      const view = getBaseView(base)!;
      let op: LayoutOp = addTab(tab, { groupId });
      let newGroup: string | null = null;
      if (split && canSplit(view.root, groupId, "right", size.current?.w ?? 0, size.current?.h ?? 0)) {
        newGroup = newGroupId();
        op = splitGroup(groupId, "right", tab, newGroup);
      }
      store().applyOp(base, op);
      if (newGroup && intent !== "agent") store().focusGroup(base, newGroup);
      show(tab.id, intent);
    };

    return registerBrowserOpener({
      open: (url, contextId, intent) => {
        const view = getBaseView(base);
        if (!view) return false;
        const checkout = checkoutOf(contextId);
        const focused = focusedGroupId(view, getBaseWindow(base));
        const plan = planBrowserOpen({ layout: view, focusedGroupId: focused, checkout, urlOf }, url, intent);
        if (plan.action === "show") {
          if (plan.navigate) navigate(plan.tabId, url);
          else useWorkspaceStore.getState().updateBrowserNav(plan.tabId, revisitNav);
          show(plan.tabId, intent);
        } else {
          const tab = browserTab(checkout, { url, preview: plan.preview });
          navigate(tab.id, url);
          add(tab, plan.groupId, plan.split, intent);
        }
        return true;
      },
      openBlank: (contextId) => {
        const view = getBaseView(base);
        if (!view) return;
        const checkout = checkoutOf(contextId);
        const focused = focusedGroupId(view, getBaseWindow(base));
        const plan = planBlankTab({ layout: view, focusedGroupId: focused, checkout, urlOf });
        if (plan.action === "show") {
          useBrowserLayerStore.getState().setFocusAddress(plan.tabId);
          show(plan.tabId, "link");
        } else {
          const tab = browserTab(checkout);
          useBrowserLayerStore.getState().setFocusAddress(tab.id);
          add(tab, plan.groupId, false, "link");
        }
      },
    });
  }, [base, size]);
}
