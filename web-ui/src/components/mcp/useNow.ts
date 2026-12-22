import { useEffect, useState } from "react";

/** The current time, re-read every `everyMs` (and on every render after a data change). */
export function useNow(everyMs: number): number {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return Date.now();
}
