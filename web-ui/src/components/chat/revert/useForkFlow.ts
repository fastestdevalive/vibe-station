import { useCallback, useRef } from "react";
import type { ApiInstance } from "@/api";
import type { ForkBody } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { navigateTo } from "@/lib/links/linkNavigator";
import { fromWire } from "@/lib/mentions";
import { routeForSession } from "@/lib/openSession";
import { showToast } from "@/lib/toast";
import { replaceComposer } from "../composerHandoff";

export const APPROXIMATE_FORK_TEXT = "This agent can't be forked exactly. It gets the earlier chat as a file.";

/** Fork: create the session, hand it the left-out message, open it. */
export function useForkFlow(api: ApiInstance, sessionId: string | null) {
  const forking = useRef(false);
  return useCallback(
    async (turnId: string, include: ForkBody["include"]) => {
      if (!sessionId || forking.current) return;
      forking.current = true;
      try {
        const { session, message, memory } = await api.forkSession(sessionId, { turnId, include });
        useServerStore.getState().applySessionCreated(session);
        if (message) {
          replaceComposer(api, session.id, {
            text: fromWire(message.text, message.mentions),
            attachments: message.attachments,
          });
        }
        navigateTo(routeForSession(session));
        if (memory === "approximate") showToast(APPROXIMATE_FORK_TEXT);
      } catch (err) {
        showToast(apiErrorText(err, "Couldn't fork the chat."));
      } finally {
        forking.current = false;
      }
    },
    [api, sessionId],
  );
}
