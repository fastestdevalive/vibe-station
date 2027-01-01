/** The daemon replies to a rejected call with `{ "error": "…" }`; `ApiError.message`
 *  carries that raw body, so unwrap it. A plain message is returned as is. */
export function apiErrorRaw(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string") {
      return (parsed as { error: string }).error;
    }
  } catch {
    // not JSON — fall through to the raw text
  }
  return raw;
}

/** Daemon error codes that must never reach the user as they are. */
const CODE_TEXT: Record<string, string> = {
  dir_not_found: "That folder is gone from disk.",
  parent_cycle: "That would make a loop.",
  parent_invalid: "That agent can't lead.",
  session_archived: "This agent is archived.",
  session_not_found: "This agent is gone.",
};

/** Human-readable text for a rejected API call. */
export function apiErrorText(e: unknown, fallback = "Something went wrong"): string {
  const raw = apiErrorRaw(e);
  return Object.hasOwn(CODE_TEXT, raw) ? CODE_TEXT[raw]! : raw || fallback;
}
