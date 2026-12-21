import remarkGfm from "remark-gfm";
import type { Options } from "react-markdown";
import {
  buildFileUrl,
  commitHrefFor,
  entityHrefFor,
  getPathRefType,
  MAX_ENTITY_CANDIDATES_PER_BLOCK,
  MAX_LINKS_PER_BLOCK,
  tokenize,
} from "./tokenizeRefs";

/** Candidates that only render as links once confirmed (session/worktree/commit/ref), vs `vst://open`. */
const isEntityHref = (href: string) => href.startsWith("vst://") && !href.startsWith("vst://open?");

// Minimal mdast node type without requiring @types/mdast or unist-util-visit
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
  position?: MdPosition;
}

interface MdPosition {
  start: { line: number; column: number; offset?: number };
  end: { line: number; column: number; offset?: number };
}

/**
 * Position for a piece of split text, `skip` decoded characters in. The start moves; the end deliberately stays
 * the whole node's end: `skip` counts decoded text but offsets index the raw source (escapes, entities and list
 * indentation differ), so a computed end can fall short and the streaming fade would miss the last characters.
 * The fade only needs a safe upper bound.
 */
function positionFrom(position: MdPosition | undefined, skip: number): MdPosition | undefined {
  const offset = position?.start.offset;
  if (!position || offset == null) return position;
  return { start: { ...position.start, offset: offset + skip }, end: position.end };
}

export function remarkLinkifyPaths(): (tree: MdNode) => void {
  return (tree) => {
    const budget = { left: MAX_LINKS_PER_BLOCK, entities: MAX_ENTITY_CANDIDATES_PER_BLOCK };
    function walk(node: MdNode, insideLink: boolean): MdNode[] {
      if (node.type === "code") return [node]; // never inside fenced code blocks
      const inLink = insideLink || node.type === "link" || node.type === "linkReference";

      // Inline code that is, as a whole, a path / local URL / id candidate: wrap it in a link.
      if (!inLink && node.type === "inlineCode" && node.value) {
        const value = node.value.trim();
        const refType = getPathRefType(value, { inline: true });
        let url: string | null = null;
        if (refType === "local-dev") url = `http://${value}`;
        else if (refType) url = buildFileUrl(value);
        else if (budget.entities > 0 && (url = entityHrefFor(value) ?? commitHrefFor(value, { inline: true }))) budget.entities--;
        return url ? [{ type: "link", url, children: [node] }] : [node];
      }

      if (!inLink && node.type === "text" && node.value) {
        if (budget.left <= 0 && budget.entities <= 0) return [node];
        const segments = tokenize(node.value, { maxLinks: budget.left, maxEntities: budget.entities });
        const found = segments.filter((s) => s.kind === "link");
        if (found.length === 0) return [node];
        const entities = found.filter((s) => isEntityHref(s.href)).length;
        budget.entities -= entities;
        budget.left -= found.length - entities;
        return segments.map((seg): MdNode => {
          const piece: MdNode = { type: "text", value: seg.text, position: positionFrom(node.position, seg.start) };
          return seg.kind === "link" ? { type: "link", url: seg.href, children: [piece] } : piece;
        });
      }

      if (node.children) node.children = node.children.flatMap((child) => walk(child, inLink));
      return [node];
    }
    walk(tree, false);
  };
}

type RemarkPlugins = NonNullable<Options["remarkPlugins"]>;
/** Markdown plugins for views that linkify bare paths/ids (one shared list; stable identity for memoised blocks). */
export const REMARK_PLUGINS_LINKIFY = [remarkGfm, remarkLinkifyPaths] as RemarkPlugins;
