import type { ReactNode } from "react";
import { TriangleAlert } from "lucide-react";

/** A calm inline notice (card surface, thin border, warning accent) for errors and recoverable conditions. */
export function UpdateNotice({ children }: { children: ReactNode }) {
  return (
    <div className="update-dialog__error-box" role="alert">
      <TriangleAlert size={14} className="update-dialog__notice-icon" aria-hidden="true" />
      <div className="update-dialog__notice-body">{children}</div>
    </div>
  );
}
