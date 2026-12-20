import type { ReactNode } from "react";
import type { ActionId, ActionModel, UiAction } from "./updateActions";

/** What each action does in the surface that renders the model. */
export type ActionHandlers = Partial<Record<ActionId, () => void>>;

export interface ActionButtonsProps {
  model: Pick<ActionModel, "primary" | "secondary" | "links">;
  handlers: ActionHandlers;
  /** The action whose request is running: shows its busy label and disables the buttons. */
  pending?: ActionId | null;
  /** Release page for a `view_release` action. */
  releaseUrl?: string;
}

function ModelButton({
  action,
  primary,
  sole,
  handlers,
  pending,
  releaseUrl,
}: { action: UiAction; primary: boolean; sole?: boolean } & Omit<ActionButtonsProps, "model">) {
  // A lone Close/Done is the call to action; only Cancel stays quiet when alone.
  const quiet = action.quiet && !(sole && action.id !== "cancel");
  const cls = primary && !quiet ? "btn btn--primary" : "btn btn--ghost";
  if (action.id === "view_release") {
    return (
      <a href={releaseUrl} target="_blank" rel="noopener noreferrer" className={cls}>
        {action.label}
      </a>
    );
  }
  // An action this surface does not offer (e.g. Close in Settings) renders nothing.
  if (!handlers[action.id]) return null;
  const isPending = pending === action.id;
  return (
    <button
      type="button"
      className={cls}
      disabled={Boolean(pending) && !(isPending && action.id === "cancel")}
      onClick={handlers[action.id]}
    >
      {isPending && action.busyLabel ? action.busyLabel : action.label}
    </button>
  );
}

/** The footer: secondary (left) then primary (right). Never more than two buttons. */
export function ActionButtons({ model, ...rest }: ActionButtonsProps) {
  return (
    <>
      {model.secondary ? <ModelButton action={model.secondary} primary={false} {...rest} /> : null}
      {model.primary ? <ModelButton action={model.primary} primary sole={!model.secondary} {...rest} /> : null}
    </>
  );
}

/** Quiet text links (Skip this version, Show in Finder, ...). */
export function ActionLinks({ model, handlers, pending }: Omit<ActionButtonsProps, "releaseUrl">): ReactNode {
  if (model.links.length === 0) return null;
  return (
    <div className="update-dialog__links">
      {model.links.filter((l) => handlers[l.id]).map((l) => (
        <button
          key={l.id}
          type="button"
          className="update-dialog__link"
          disabled={Boolean(pending)}
          onClick={handlers[l.id]}
        >
          {l.label}
        </button>
      ))}
    </div>
  );
}
