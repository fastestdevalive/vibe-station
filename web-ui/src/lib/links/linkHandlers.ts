import { emitLinkNotice } from "./linkNotice";
import { openLocalDevUrl } from "./localDevUrl";
import { openEntityLink } from "./openEntityLink";
import { openExternal } from "./openExternal";
import { openFileLink } from "./openFileLink";
import type { LinkContext, LinkTarget } from "./types";

const MARKDOWN_ROOTS = ".chat-md-segments, .workspace-markdown-preview";

/** Scroll to `#id` inside the clicked message/document (never changes `location.hash`). */
function scrollToAnchor(id: string, ev?: MouseEvent | KeyboardEvent): void {
  const from = ev?.target instanceof Element ? ev.target.closest(MARKDOWN_ROOTS) : null;
  const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id.replace(/[^\w-]/g, "\\$&");
  (from ?? document.querySelector(MARKDOWN_ROOTS))?.querySelector("#" + escaped)?.scrollIntoView({ block: "nearest" });
}

function open(t: LinkTarget, ctx: LinkContext, ev?: MouseEvent | KeyboardEvent): void | Promise<void> {
  switch (t.kind) {
    case "file":
      return openFileLink(t, ctx);
    case "external":
    case "system-scheme":
      return openExternal(t.url);
    case "local-dev-url":
      return openLocalDevUrl(t.url, { external: !!ev && (ev.metaKey || ev.ctrlKey) });
    case "anchor":
      return scrollToAnchor(t.id, ev);
    case "session":
    case "worktree":
    case "project":
    case "commit":
      return openEntityLink(t, ctx);
    default:
      return; // "blocked", and "forge-ref" (rendered as a plain https anchor): nothing to open
  }
}

/** Open a link target. Runs synchronously inside the click (popup blockers); any failure becomes a notice. */
export function dispatchLink(t: LinkTarget, ctx: LinkContext, ev?: MouseEvent | KeyboardEvent): void {
  const fail = (e: unknown) => {
    console.warn("[links]", t.kind, e);
    emitLinkNotice("Could not open link");
  };
  try {
    const r = open(t, ctx, ev);
    if (r instanceof Promise) r.catch(fail);
  } catch (e) {
    fail(e);
  }
}
