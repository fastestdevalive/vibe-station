import { Fragment, memo, useMemo } from "react";
import { MarkdownLink } from "@/components/links/MarkdownLink";
import { canLink, useLinkContext } from "./LinkContextReact";
import { tokenize } from "@/lib/links/tokenizeRefs";

/**
 * Plain text with tappable file references (`src/a.rs:12`, `a.rs:10-20`, grep/rustc output lines).
 * Renders the text unchanged when there is no link context.
 */
export const LinkedText = memo(function LinkedText({ text }: { text: string }) {
  const ctx = useLinkContext();
  const linkable = canLink(ctx);
  const segments = useMemo(() => (linkable ? tokenize(text) : null), [linkable, text]);
  if (!segments || !ctx || !segments.some((s) => s.kind === "link")) return <>{text}</>;
  return (
    <>
      {segments.map((seg) =>
        seg.kind === "link" ? (
          <MarkdownLink key={seg.start} href={seg.href} ctx={ctx}>
            {seg.text}
          </MarkdownLink>
        ) : (
          <Fragment key={seg.start}>{seg.text}</Fragment>
        ),
      )}
    </>
  );
});
