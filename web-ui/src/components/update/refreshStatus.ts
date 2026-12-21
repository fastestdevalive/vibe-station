import { fetchUpdateStatus } from "@/api/update";
import { useUpdateStore } from "@/hooks/useUpdateStore";

/**
 * Re-read the daemon's snapshot WITHOUT forcing a GitHub check (a cheap local
 * read; the daemon drops a saved package whose file is gone). Run when the
 * dialog opens or Settings > Updates mounts, so a deleted download never keeps
 * offering Install. Errors keep the last snapshot; there is no polling.
 */
export async function refreshUpdateStatus(): Promise<void> {
  try {
    useUpdateStore.getState().setFromCheck(await fetchUpdateStatus(false));
  } catch {
    /* keep the last known snapshot */
  }
}
