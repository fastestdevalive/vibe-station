import type { ApiInstance } from "@/api";
import { Banner } from "@/components/ui/Banner";
import { apiErrorText } from "@/lib/apiErrorText";
import { showToast } from "@/lib/toast";
import { useVibesStore } from "@/store/vibesStore";
import { fileLabel } from "./vibeModel";

export function ExternalEditBanner({
  api,
  vibeId,
  file,
  changedLines,
  onDone,
}: {
  api: ApiInstance;
  vibeId: string;
  file: string;
  changedLines?: number;
  onDone: () => void;
}) {
  const act = async (keep: boolean) => {
    try {
      await (keep ? api.keepVibeExternal(vibeId, { file }) : api.revertVibeExternal(vibeId, { file }));
      useVibesStore.getState().clearExternal(vibeId, file);
      onDone();
    } catch (e) {
      showToast(apiErrorText(e, keep ? "Couldn't keep the new version." : "Couldn't revert the file."));
    }
  };
  const lines = changedLines ? `: ${changedLines} ${changedLines === 1 ? "line" : "lines"} changed` : "";
  return (
    <Banner
      tone="warn"
      className="vibe-banner"
      actions={
        <>
          <button type="button" className="btn" onClick={() => void act(false)}>
            Revert
          </button>
          <button type="button" className="btn btn--primary" onClick={() => void act(true)}>
            Keep
          </button>
        </>
      }
    >
      {fileLabel(file)} was edited outside vibe-station{lines}. Keep the new version, or go back to the last one saved
      here?
    </Banner>
  );
}
