import { isValidElement, type ReactNode } from "react";

/** The plain text of rendered children, through any wrapping elements (`<code>`, highlight and find-mark spans). */
export function reactText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(reactText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? reactText(node.props.children) : "";
}
