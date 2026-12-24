import { useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";

export interface Checkout {
  id: string;
  scope: Extract<FileScope, "project" | "worktree">;
  name: string;
}

export interface CheckoutFiles {
  checkout: Checkout;
  files: string[];
}

const PER_CHECKOUT = 6;
const DEBOUNCE_MS = 60;

/** File names matching `query` in every checkout a space's agents work in, kept apart. */
export function useSpaceFileSearch(api: ApiInstance, checkouts: Checkout[], query: string): CheckoutFiles[] {
  const [result, setResult] = useState<CheckoutFiles[]>([]);
  const key = checkouts.map((c) => c.id).join(",");

  useEffect(() => {
    if (!key) {
      setResult([]);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void Promise.all(
        checkouts.map(async (checkout) => {
          try {
            const found = await api.fileSearch(checkout.id, query, PER_CHECKOUT, controller.signal, checkout.scope);
            return { checkout, files: found.files };
          } catch {
            // One unreadable checkout (or a superseded query) must not hide the others.
            return { checkout, files: [] };
          }
        }),
      ).then((next) => {
        if (!controller.signal.aborted) setResult(next);
      });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // `key` stands for `checkouts`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key, query]);

  return result;
}
