import { useCallback, useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import type { CliId } from "@/api/types";

/** The models a CLI lists, with the daemon's reason when it could not and a way to ask again. */
export function useCliModels(api: ApiInstance, cli: CliId | null) {
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Another CLI's list or error must not show during a switch; a retry keeps its error until the answer.
  useEffect(() => {
    setModels([]);
    setError(null);
  }, [api, cli]);

  useEffect(() => {
    if (!cli) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const settle = (next: string[], err: string | null) => {
      if (cancelled) return;
      setLoading(false);
      setModels(next);
      setError(err);
    };
    api.listCliModels(cli).then(
      (r) => (r.error ? settle([], r.error) : settle(r.models, null)),
      (e: unknown) => settle([], e instanceof Error ? e.message : "Could not fetch models"),
    );
    return () => {
      cancelled = true;
    };
  }, [api, cli, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { models, loading, error, retry };
}
