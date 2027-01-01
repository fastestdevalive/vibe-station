import { X } from "lucide-react";
import type { ApiInstance } from "@/api";
import { DeviceList } from "@/components/devices/DeviceList";
import { DockedListLayout } from "@/components/layout/DockedListLayout";
import { RailHeader } from "@/components/layout/RailHeader";
import { ToolActionsHost } from "@/components/layout/TopActionsSlot";
import { useToolsInset } from "@/context/ToolsInsetContext";
import { useLayout } from "@/hooks/useLayout";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useDevicesStore } from "@/store/devicesStore";
import "@/styles/devices.css";

const DEFAULT_WIDTH = 252;
const DEFAULT_HEIGHT = 320;

interface DevicesPanelProps {
  api: ApiInstance;
  /** Context id, for the list's persisted size. */
  contextId: string;
  /** Desktop with splits: the pane is only the list, devices open as tabs. */
  listOnly: boolean;
}

/** The Devices tool: the machine's emulators, simulators and phones. */
export function DevicesPanel({ api, contextId, listOnly }: DevicesPanelProps) {
  const machine = useDevicesStore((s) => s.list?.machine);
  const { toolPanelTab, setToolPanelTab, toggleToolPanel } = useLayout();
  const { listHostsPane } = useToolsInset();
  const open = useWorkspaceStore((s) => s.devicesListVisible);
  // With splits the X collapses the list and leaves the rail; without them the pane is the list.
  const close = () => {
    if (listOnly) useWorkspaceStore.getState().setDevicesListVisible(false);
    else if (toolPanelTab === "devices") toggleToolPanel();
    else setToolPanelTab("files");
  };

  const list = (
    <aside className="dv-list" aria-label="Devices">
      <RailHeader
        // The pane controls go to whichever bar is on screen: this header, or the content column's (hidden when compact).
        host={listOnly && !listHostsPane ? "none" : "tool"}
        left={
          <>
            <span className="rail-header__title">Devices</span>
            {machine ? (
              <span className="dv-list__machine" title="The machine vibe-station runs on. Phones must be plugged into it.">
                {machine}
              </span>
            ) : null}
          </>
        }
        right={
          <button type="button" className="tab tab--icon tool-bar-btn" aria-label={listOnly ? "Close devices list" : "Close tools pane"} title={listOnly ? "Close" : "Close (⌘\\)"} onClick={close}>
            <X size={13} />
          </button>
        }
      />
      <DeviceList api={api} />
    </aside>
  );

  if (!listOnly) return list;
  return (
    <DockedListLayout
      wt={contextId}
      open={open}
      handleLabel="devices"
      topbar={<ToolActionsHost when={!listHostsPane} />}
      sizeKey="devices"
      defaultWidth={DEFAULT_WIDTH}
      defaultHeight={DEFAULT_HEIGHT}
      minWidthDesktop={DEFAULT_WIDTH}
      list={list}
    >
      {null}
    </DockedListLayout>
  );
}
