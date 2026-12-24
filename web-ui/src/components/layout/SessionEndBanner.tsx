/** The strip under an ended agent: exited (Resume), done (Mark as not done) and a failed resume. */
import { useEffect, useState } from "react";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { Session } from "@/api/types";
import { apiErrorRaw, apiErrorText } from "@/lib/apiErrorText";
import { openNewAgentDraft } from "@/lib/projectDraft";
import { baseOfSession } from "@/lib/baseRoutes";
import { sessionLabel } from "@/lib/sessionLabel";
import { showToast } from "@/lib/toast";

/** Daemon recovery slugs (vst-git recover.rs) are internal codes; show words. */
const RECOVERY_REASON_TEXT: Record<string, string> = {
  "daemon-restart-during-spawn": "the daemon restarted while it was starting",
  "direct-pty-died-with-daemon": "it ended when the daemon stopped",
  "json-restart-reconcile": "it ended when the daemon restarted",
  "recovered-from-not-started": "it never finished starting",
};

interface SessionEndBannerProps {
  api: ApiInstance;
  sessionId: string;
  session?: Session | undefined;
  state: "done" | "exited";
  /** Rich Chat: the composer below also resumes it. */
  chat?: boolean;
  /** After a successful resume (the terminal re-opens its stream). */
  onResumed?: () => void;
}

export function SessionEndBanner({ api, sessionId, session, state, chat = false, onResumed }: SessionEndBannerProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ code: string; text: string } | null>(null);
  useEffect(() => {
    setPending(false);
    setError(null);
  }, [sessionId]);

  const done = state === "done";
  const reason = session?.stateReason;
  const message = done
    ? "Marked as done. The agent is stopped."
    : `This session ended.${chat ? " Send a message to resume it." : ""}${
        reason ? ` (${RECOVERY_REASON_TEXT[reason] ?? reason})` : ""
      }`;

  async function resume() {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      if (done) {
        await api.undoneSession(sessionId);
        showToast(`${session ? sessionLabel(session) : "The agent"} is not done: it's live again.`);
      } else {
        await api.resumeSession(sessionId);
      }
      onResumed?.();
    } catch (err) {
      // 404: the daemon already deleted this exited terminal (its tab is going away via `session:deleted`).
      if (!(err instanceof ApiError && err.status === 404)) {
        setError({ code: apiErrorRaw(err), text: apiErrorText(err, "Couldn't resume the session.") });
      }
    } finally {
      setPending(false);
    }
  }

  const dirGone = error?.code === "dir_not_found";
  const base = session ? baseOfSession(session) : null;
  return (
    <>
      <div className="session-end tcol">
        <span className="session-end__msg">{message}</span>
        {pending ? (
          <span className="terminal-resume-busy" role="status" aria-live="polite" aria-label="Resuming session">
            <span className="terminal-resume-busy__ring" aria-hidden />
            <span className="terminal-resume-busy__label">Resuming…</span>
          </span>
        ) : (
          <button type="button" className="btn session-end__btn" onClick={() => void resume()}>
            {done ? "Mark as not done" : "Resume"}
          </button>
        )}
      </div>
      {error ? (
        // Its own row, so `role="alert"` announces only the failure.
        <div className="session-end session-end--error tcol" role="alert">
          <span className="session-end__msg">
            {dirGone
              ? `Couldn't resume: the folder ${session?.dir || "root"} is gone from disk.`
              : `Resume failed: ${error.text}`}
          </span>
          {dirGone && base ? (
            <button type="button" className="btn session-end__btn" onClick={() => void openNewAgentDraft(api, { base, anotherFolder: true })}>
              Another folder…
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
