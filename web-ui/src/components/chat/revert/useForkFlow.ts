import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { ForkBody } from "@/api/types";
import { selectFromOutside } from "@/components/map/mapNavigation";
import { useServerStore } from "@/hooks/useServerStore";
import { apiErrorText } from "@/lib/apiErrorText";
import { navigateTo } from "@/lib/links/linkNavigator";
import { fromWire } from "@/lib/mentions";
import { routeForSession } from "@/lib/openSession";
import { showToast } from "@/lib/toast";
import { replaceComposer } from "../composerHandoff";

export const APPROXIMATE_FORK_TEXT = "This agent can't be forked exactly. It gets the earlier chat as a file.";

/** A Fork waiting for the user's yes. */
export interface ForkAsk {
  sessionId: string;
  turnId: string;
  include: ForkBody["include"];
}

/** Fork: ask, create the session, hand it the left-out message, open it. */
export function useForkFlow(api: ApiInstance, sessionId: string | null) {
  const [pending, setPending] = useState<ForkAsk | null>(null);
  const forking = useRef(false);

  const ask = useCallback(
    (turnId: string, include: ForkBody["include"]) => {
      if (sessionId && !forking.current) setPending({ sessionId, turnId, include });
    },
    [sessionId],
  );
  const cancel = useCallback(() => setPending(null), []);
  // Another chat in this pane: an unanswered ask does not wait for the user to come back.
  useEffect(() => setPending(null), [sessionId]);

  const fork = async ({ sessionId: source, turnId, include }: ForkAsk) => {
    if (forking.current) return;
    forking.current = true;
    try {
      const { session, message, memory } = await api.forkSession(source, { turnId, include });
      useServerStore.getState().applySessionCreated(session);
      if (message) {
        replaceComposer(api, session.id, {
          text: fromWire(message.text, message.mentions),
          attachments: message.attachments,
        });
      }
      selectFromOutside(session, null);
      navigateTo(routeForSession(session));
      if (memory === "approximate") showToast(APPROXIMATE_FORK_TEXT);
    } catch (err) {
      showToast(apiErrorText(err, "Couldn't fork the chat."));
    } finally {
      forking.current = false;
    }
  };

  // An ask from another chat is not shown in this one.
  const shown = pending?.sessionId === sessionId ? pending : null;
  const confirm = () => {
    if (!shown) return;
    setPending(null);
    void fork(shown);
  };

  return { pending: shown, ask, cancel, confirm };
}

export type ForkFlow = ReturnType<typeof useForkFlow>;
