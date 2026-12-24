interface SpawningPlaceholderProps {
  reason: "spawning" | "reconnecting";
  /** The agent's harness name ("Claude Code"); omitted for a shell. */
  harness?: string | undefined;
}

export function SpawningPlaceholder({ reason, harness }: SpawningPlaceholderProps) {
  const label = reason === "reconnecting" ? "Reconnecting…" : harness ? `Starting ${harness}…` : "Starting…";
  return (
    <div className="spawning-placeholder" role="status" aria-live="polite" aria-label={label}>
      <span className="spawning-placeholder__dot" aria-hidden />
      <span className="spawning-placeholder__label">{label}</span>
    </div>
  );
}
