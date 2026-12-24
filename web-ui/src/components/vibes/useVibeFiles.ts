import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { MemoryEntry, Vibe, VibeTopicSummary } from "@/api/types";
import { apiErrorText } from "@/lib/apiErrorText";
import { useVibesStore } from "@/store/vibesStore";

export interface VibeFiles {
  about: string | null;
  memory: MemoryEntry[] | null;
  topics: VibeTopicSummary[] | null;
  error: string | null;
  /** Wire file ids with an unacknowledged outside edit → changed lines (unknown after a reload). */
  external: { file: string; changedLines?: number }[];
  reload: () => void;
}

const NO_CHANGES = {};

/**
 * A Vibe's memory files (VIBE.md, MEMORY.md, topics). Re-read whenever the Vibe row or an outside edit
 * changes. The bodies are never logged.
 */
export function useVibeFiles(api: ApiInstance, vibe: Vibe): VibeFiles {
  const [data, setData] = useState<Pick<VibeFiles, "about" | "memory" | "topics" | "error">>({
    about: null,
    memory: null,
    topics: null,
    error: null,
  });
  const [inferred, setInferred] = useState<string[]>([]);
  const events = useVibesStore((s) => s.external[vibe.id]) ?? NO_CHANGES;
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [about, memory, topics] = await Promise.all([
        api.getVibeAbout(vibe.id),
        api.listVibeMemory(vibe.id),
        api.listVibeTopics(vibe.id),
      ]);
      // The `vibe:external` event is transient: after a reload, work out which file is pending.
      let pending: string[] = [];
      if (vibe.externalPending) {
        const read = await Promise.all(topics.map((t) => api.getVibeTopic(vibe.id, t.name)));
        pending = [
          ...(about.externalPending ? ["VIBE.md"] : []),
          ...read.filter((t) => t.externalPending).map((t) => `topic:${t.name}`),
        ];
        if (!pending.length) pending = ["MEMORY.md"];
      }
      if (mine !== seq.current) return;
      setInferred(pending);
      setData({ about: about.text, memory, topics, error: null });
    } catch (e) {
      if (mine === seq.current) setData((d) => ({ ...d, error: apiErrorText(e, "Couldn't load the Vibe's memory.") }));
    }
  }, [api, vibe.id, vibe.externalPending]);

  const reload = useCallback(() => void load(), [load]);
  useEffect(() => {
    reload();
  }, [reload, vibe, events]);

  const live = events as Record<string, { changedLines: number }>;
  const files = Object.keys(live).length ? Object.keys(live) : inferred;
  return {
    ...data,
    external: files.map((file) => ({ file, ...(live[file] ? { changedLines: live[file].changedLines } : {}) })),
    reload,
  };
}
