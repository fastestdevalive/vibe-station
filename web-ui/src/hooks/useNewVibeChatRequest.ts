import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";

/**
 * The sidebar's "New chat with <Vibe>" request (`location.state.newVibeChat`): `open` runs once the view is `ready`,
 * then the state is cleared so Back or a reload does not replay it.
 */
export function useNewVibeChatRequest(ready: boolean, open: () => void): void {
  const { pathname, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const handled = useRef<number | null>(null);
  const request = (state as { newVibeChat?: number } | null)?.newVibeChat ?? null;

  useEffect(() => {
    if (!ready || request === null || request === handled.current) return;
    handled.current = request;
    open();
    navigate({ pathname, search, hash }, { replace: true, state: null });
  }, [ready, request, open, navigate, pathname, search, hash]);
}
