import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * A markdown link sits inside a `<p>`, and the comment kit is made of block elements: render through a portal
 * into a `<span>` at the link's place, which React accepts.
 */
export function OutOfParagraph({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLSpanElement | null>(null);
  return (
    <>
      <span ref={setHost} />
      {host ? createPortal(children, host) : null}
    </>
  );
}
