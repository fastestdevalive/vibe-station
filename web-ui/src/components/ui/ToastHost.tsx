import { useSyncExternalStore } from "react";
import { dismissToast, getToast, subscribeToast } from "@/lib/toast";
import { Toast } from "./Toast";

/** Renders `showToast` messages; mounted once in `App.tsx`. */
export function ToastHost() {
  const toast = useSyncExternalStore(subscribeToast, getToast);
  if (!toast) return null;
  return (
    <div className="toast-host">
      <Toast key={toast.id} autoDismissMs={toast.action ? 8000 : 4000} onDismiss={() => dismissToast(toast.id)}>
        {toast.text}
        {toast.action ? (
          <>
            {" "}
            <button
              type="button"
              className="toast__action"
              onClick={() => {
                toast.action?.run();
                dismissToast(toast.id);
              }}
            >
              {toast.action.label}
            </button>
          </>
        ) : null}
      </Toast>
    </div>
  );
}
