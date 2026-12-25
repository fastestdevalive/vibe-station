import { useCallback, useEffect, useRef, useState } from "react";
import type { NewBox } from "@/components/comments/surface";
import type { VideoSurface } from "./videoSurface";

interface Still {
  pick: NewBox["pick"];
  picture: Blob | null;
  version: number;
}

/**
 * The still of the comment being written. A resumed one has none, and one taken before the file was replaced
 * (`videoVersion`) is of the old video: both are drawn again once the video shows that moment. `missing`: there is none (yet), and the box
 * has to say so.
 */
export function useBoxStill(box: NewBox | null, surface: VideoSurface | null, videoVersion = 0) {
  // By box id: a late answer about an earlier box must not replace this one's.
  const [stills, setStills] = useState<ReadonlyMap<number, Still>>(new Map());
  const put = useCallback((boxId: number, still: Still) => setStills((all) => new Map(all).set(boxId, still)), []);
  const own = box ? stills.get(box.id) : undefined;
  const mine = own && own.pick === box?.pick && own.version === videoVersion ? own : null;
  // Which video this box's own picture is of: the one there when the box (or its new pick) appeared.
  const taken = useRef<{ boxId?: number; pick?: NewBox["pick"]; version: number }>({ version: 0 });
  if (box && (taken.current.boxId !== box.id || taken.current.pick !== box.pick)) taken.current = { boxId: box.id, pick: box.pick, version: videoVersion };
  const stale = !!box && taken.current.version !== videoVersion;
  const lost = !!box && (stale || (!box.pick && !box.picture));
  const boxId = box?.id;
  const pick = box?.pick ?? null;
  const timeMs = box?.target?.kind === "video" ? box.target.timeMs : undefined;

  useEffect(() => {
    if (!lost || boxId === undefined || timeMs === undefined || !surface) return;
    let done = false;
    let unsubscribe = () => {};
    const stop = () => {
      done = true;
      unsubscribe();
    };
    const attempt = async () => {
      const picture = await surface.frameAt(timeMs);
      if (!picture || done) return;
      stop();
      put(boxId, { pick, picture, version: videoVersion });
    };
    const run = async () => {
      await surface.freeze?.();
      if (done) return;
      // Also later: a slow video, or a viewer who had scrubbed away and comes back.
      unsubscribe = surface.subscribe(() => void attempt());
      await attempt();
      if (!done) put(boxId, { pick, picture: null, version: videoVersion });
    };
    void run();
    return stop;
  }, [lost, boxId, pick, timeMs, videoVersion, surface, put]);

  // Three states: the box's own picture (not lost), being redrawn (`pending`), redrawn or given up (`mine`).
  return {
    stale,
    picture: mine ? mine.picture : lost ? null : (box?.picture ?? null),
    pending: lost && !mine,
    missing: mine ? !mine.picture : !lost && !!box?.noPicture,
    /** The still was drawn again because the file was replaced. */
    retaken: stale && !!mine?.picture,
  };
}
