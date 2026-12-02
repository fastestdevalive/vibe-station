import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { copyText } from "@/lib/copyText";
import { usePortalRoot } from "../../context/DemoEnv";

interface CodeElementProps {
  className?: string;
  children?: ReactNode;
}

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return "";
}

function findCodeChild(children: ReactNode) {
  for (const child of Children.toArray(children)) {
    if (isValidElement<CodeElementProps>(child) && child.type === "code") return child;
  }
  return null;
}

function languageFromClassName(className: string | undefined): string | null {
  if (!className) return null;
  for (const cls of className.split(/\s+/)) {
    if (cls.startsWith("language-")) return cls.slice("language-".length) || null;
  }
  return null;
}

/** A host-supplied scroller for wide blocks (the chat's `ScrollRegion`); absent in the file preview. */
export type WideScroller = (props: { label: string; className?: string; children: ReactNode }) => ReactNode;

export function CodeBlock({ children, scroller: Scroller }: { children?: ReactNode; scroller?: WideScroller }) {
  const portalRoot = usePortalRoot();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current); }, []);

  const codeChild = findCodeChild(children);
  const language = languageFromClassName(codeChild?.props.className);
  const rawText = codeChild ? extractText(codeChild.props.children) : extractText(children);
  const displayLang = language ?? "text";

  const handleCopy = useCallback(async () => {
    const text = rawText.replace(/\n$/, "");
    const ok = await copyText(text, portalRoot);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1500);
  }, [rawText]);

  return (
    <div className="workspace-md-code-block">
      {/* UI chrome ("ts", "Copy"): not part of the text a review comment quotes (`surfaceText`). */}
      <div className="workspace-md-code-block-header" data-comment-ignore="">
        <span className="workspace-md-code-block-lang">{displayLang}</span>
        <button
          type="button"
          onClick={handleCopy}
          className={`workspace-md-code-block-copy${copied ? " workspace-md-code-block-copy--copied" : ""}`}
          aria-label="Copy code to clipboard"
        >
          {copied ? "✓ Copied" : "Copy"}
        </button>
      </div>
      {Scroller ? (
        <Scroller label={`Code block, ${displayLang}`} className="scroll-region--md scroll-region--code">
          <pre>{children}</pre>
        </Scroller>
      ) : (
        <pre>{children}</pre>
      )}
    </div>
  );
}
