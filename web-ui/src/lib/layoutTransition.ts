/**
 * How long a toggle's transition hint stays live (`useStore`'s `layoutTransitionHint`). Comfortably longer than the
 * transitions it gates (the 0.15s `--transition-fast` flex-grow one and the docked list's `--vs-dur-move` 380ms slide,
 * MINIMAL-UI M12), so the hint never lapses mid-animation. The tools pane slide reads the hint only at its start.
 * Lives here (no store import) so it can be shared without a cycle.
 */
export const LAYOUT_TRANSITION_HINT_MS = 450;
