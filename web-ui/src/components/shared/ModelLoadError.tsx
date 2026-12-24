import { useEffect, useRef } from "react";
import { RotateCw, TriangleAlert } from "lucide-react";
import "./ModelLoadError.css";

interface ModelLoadErrorProps {
  /** Why the list could not be loaded. */
  reason: string;
  loading: boolean;
  disabled?: boolean | undefined;
  /** Icon-only retry, where the row has no space for the word. */
  compact?: boolean;
  onRetry: () => void;
}

/**
 * A successful Retry removes the button: if it had focus, hand focus to the model select that replaces it.
 * Put `rowRef` on an element holding the button; the select is looked up in that element's parent, which outlives it.
 */
export function useFocusAfterRetry(loading: boolean, error: string | null, retry: () => void) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLElement | null>(null);
  const hadFocus = useRef(false);
  const onRetry = () => {
    const active = document.activeElement;
    hadFocus.current = !!active?.classList.contains("model-load-error") && !!rowRef.current?.contains(active);
    hostRef.current = rowRef.current?.parentElement ?? null;
    retry();
  };
  useEffect(() => {
    if (!hadFocus.current || loading || error) return;
    hadFocus.current = false;
    // Focus that has moved elsewhere in the meantime stays there.
    if (document.activeElement !== document.body) return;
    hostRef.current?.querySelector<HTMLSelectElement>('select[aria-label="Model"]')?.focus();
  }, [loading, error]);
  return { rowRef, onRetry };
}

/** Shown where a model list would be when it failed to load; the whole control retries. */
export function ModelLoadError({ reason, loading, disabled, compact, onRetry }: ModelLoadErrorProps) {
  return (
    <button
      type="button"
      className="model-load-error"
      title={reason}
      aria-label="Can't load models. Retry"
      aria-busy={loading}
      disabled={disabled}
      onClick={() => {
        if (!loading) onRetry();
      }}
    >
      <TriangleAlert size={14} aria-hidden />
      <span className="model-load-error__text">Can't load models</span>
      <span className="model-load-error__retry">
        <RotateCw size={12} aria-hidden />
        {compact ? null : loading ? "Retrying…" : "Retry"}
      </span>
    </button>
  );
}
