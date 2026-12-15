import type { ReactNode } from "react";

interface DraftFieldRowProps {
  label: string;
  children: ReactNode;
  message?: ReactNode;
  /** The message is a sentence, not a field error: let it span the row. */
  wideMessage?: boolean;
  className?: string;
}

/** A single 40px label/control row inside the draft box (see Architecture Diagram). */
export function DraftFieldRow({ label, children, message, wideMessage, className }: DraftFieldRowProps) {
  return (
    <div className={"draft-row" + (className ? " " + className : "")}>
      <div className="draft-row__line">
        <span className="draft-row__label">{label}</span>
        <span className="draft-row__control">{children}</span>
      </div>
      {message ? (
        <div className={"draft-row__msg" + (wideMessage ? " draft-row__msg--wide" : "")}>{message}</div>
      ) : null}
    </div>
  );
}
