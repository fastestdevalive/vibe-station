import { useWorkspaceStore } from "@/hooks/useStore";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { SectionHeader } from "./SectionHeader";
import { SettingsRow } from "./SettingsRow";

/** Settings › Navigation: how this device moves around (stored in the browser). */
export function NavigationSetting() {
  const click = useWorkspaceStore((s) => s.projectClickBehaviour);
  const setClick = useWorkspaceStore((s) => s.setProjectClickBehaviour);
  const openTarget = useWorkspaceStore((s) => s.cliOpenTarget);
  const setOpenTarget = useWorkspaceStore((s) => s.setCliOpenTarget);
  const recentCount = useWorkspaceStore((s) => s.recentCount);
  const setRecentCount = useWorkspaceStore((s) => s.setRecentCount);
  const recentHidden = useWorkspaceStore((s) => s.recentHidden);
  const setRecentHidden = useWorkspaceStore((s) => s.setRecentHidden);

  return (
    <div>
      <SectionHeader title="Navigation" description="How this device moves around the app." />
      <SettingsRow
        label="Click a project in Home"
        control={
          <SegmentedControl
            value={click}
            onChange={(v) => setClick(v === "focus" ? "focus" : "dashboard")}
            options={[
              { value: "dashboard", label: "Open its dashboard" },
              { value: "focus", label: "Focus the sidebar on it" },
            ]}
          />
        }
      />
      <SettingsRow
        label="vst . opens the project in"
        control={
          <SegmentedControl
            value={openTarget}
            onChange={(v) => setOpenTarget(v === "this" ? "this" : "new")}
            options={[
              { value: "new", label: "A new window or tab" },
              { value: "this", label: "This window or tab" },
            ]}
          />
        }
      />
      <SettingsRow
        label="Recent agents in the sidebar"
        control={
          <SegmentedControl
            value={recentHidden ? "off" : String(recentCount)}
            onChange={(v) => {
              setRecentHidden(v === "off");
              if (v !== "off") setRecentCount(v === "all" ? "all" : v === "10" ? 10 : 5);
            }}
            options={[
              { value: "off", label: "Hidden" },
              { value: "5", label: "5" },
              { value: "10", label: "10" },
              { value: "all", label: "All" },
            ]}
          />
        }
      />
    </div>
  );
}
