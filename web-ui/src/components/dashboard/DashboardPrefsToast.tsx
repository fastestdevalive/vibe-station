import { Toast } from "@/components/ui/Toast";
import { useDashboardLayoutStore } from "@/store/dashboardLayoutStore";

/** Renders the shared preference write error toast from `dashboardLayoutStore`. */
export function DashboardPrefsToast() {
  const lastError = useDashboardLayoutStore((s) => s.lastError);
  const clearError = useDashboardLayoutStore((s) => s.clearError);
  if (!lastError) return null;
  return (
    <Toast onDismiss={clearError} autoDismissMs={6000}>
      {lastError}
    </Toast>
  );
}
