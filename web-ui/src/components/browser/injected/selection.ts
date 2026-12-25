/** Page text corpus and selection reporting. */
import { quoteContextFromText } from "../../comments/text/anchorGeometry";
import { locateQuote } from "../../comments/text/locateQuote";
import { MAX_QUOTE_BYTES, truncateUtf8 } from "../../comments/data/limits";
import { surfaceText } from "../../comments/text/surfaceText";
import type { QuoteRef } from "./pageProtocol";
import { DOC_ID, post } from "./transport";
import { isRectVisible } from "./dom";

export type Rect = { x: number; y: number; width: number; height: number };

interface SelectionReport {
  quote: string;
  prefix: string;
  suffix: string;
  occurrence: number;
  rect: Rect;
  visible: boolean;
}

interface CorpusTextNode {
  node: Text;
  start: number;
  end: number;
}

interface FrameCorpus {
  text: string;
  nodes: CorpusTextNode[];
  compact: string;
  /** compact index → original UTF-16 index */
  compactOrig: number[];
}

const SKIP_TAGS = new Set(["script", "style", "template", "noscript"]);
const BLOCK_SELECTOR =
  "address,article,aside,blockquote,caption,dd,details,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,summary,table,tbody,td,tfoot,th,thead,tr,ul";
const EDITABLE_SELECTOR = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
const SELECTION_SETTLE_MS = 300;
const RECT_THROTTLE_MS = 60;

function compactString(s: string): string {
  return s.replace(/\s+/g, "");
}

function isSkippedElement(el: Element): boolean {
  return SKIP_TAGS.has(el.tagName.toLowerCase()) || el.hasAttribute("data-comment-ignore");
}

/** Text nodes under `root` in document order, skipping script/style/template/noscript chrome. */
function frameTextNodes(root: Element): Text[] {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      return isSkippedElement(n as Element) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
    },
  });
  const out: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text);
  return out;
}

function buildCorpus(root: Element): FrameCorpus {
  const nodes: CorpusTextNode[] = [];
  let text = "";
  for (const node of frameTextNodes(root)) {
    const start = text.length;
    text += node.data;
    nodes.push({ node, start, end: text.length });
  }
  // Plain roots reuse the shared surfaceText; roots with script/style/template/noscript use the
  // tag-skipping walk above so page scripts never become selectable text.
  if (!root.querySelector("script, style, template, noscript")) text = surfaceText(root);
  const compactChars: string[] = [];
  const compactOrig: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (!/\s/.test(ch)) {
      compactChars.push(ch);
      compactOrig.push(i);
    }
  }
  return { text, nodes, compact: compactChars.join(""), compactOrig };
}

function offsetIn(corpus: FrameCorpus, root: Element, node: Node, offset: number): number {
  const total = corpus.text.length;
  if (node !== root && !root.contains(node)) {
    return root.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING ? 0 : total;
  }
  if (node.nodeType === Node.TEXT_NODE) {
    for (const entry of corpus.nodes) {
      if (entry.node === node) {
        return entry.start + Math.max(0, Math.min(offset, entry.node.data.length));
      }
    }
    return 0;
  }
  const boundary = root.ownerDocument.createRange();
  try {
    boundary.setStart(node, offset);
    boundary.collapse(true);
  } catch {
    return 0;
  }
  let seen = 0;
  for (const entry of corpus.nodes) {
    if (boundary.comparePoint(entry.node, 0) < 0) seen += entry.end - entry.start;
    else break;
  }
  return seen;
}

function compactPosOfOrig(corpus: FrameCorpus, origPos: number): number {
  let lo = 0;
  let hi = corpus.compactOrig.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (corpus.compactOrig[mid]! < origPos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function occurrenceAtCompact(compact: string, quote: string, at: number): number {
  if (!quote) return 0;
  let n = 0;
  for (let i = compact.indexOf(quote); i !== -1 && i < at; i = compact.indexOf(quote, i + quote.length)) n += 1;
  return n;
}

function isEditableNode(node: Node | null): boolean {
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  return !!el?.closest(EDITABLE_SELECTOR);
}

function selectionRect(range: Range): Rect {
  const rects =
    typeof range.getClientRects === "function"
      ? Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0)
      : [];
  let r: { left: number; top: number; width: number; height: number } | null = rects[0] ?? null;
  if (!r && typeof range.getBoundingClientRect === "function") r = range.getBoundingClientRect();
  if (!r) {
    const el =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as Element)
        : range.startContainer.parentElement;
    const fallback = el?.getBoundingClientRect?.();
    if (fallback) r = fallback;
  }
  return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : { x: 0, y: 0, width: 0, height: 0 };
}

/**
 * The quote as shown to the user: `textContent` glues table cells and blocks together ("alphabeta"), so put a
 * space between text of different blocks. Anchoring compares without whitespace, so this changes no match.
 */
function readableText(corpus: FrameCorpus, start: number, end: number): string {
  let out = "";
  let prevBlock: Element | null = null;
  for (const entry of corpus.nodes) {
    if (entry.end <= start || entry.start >= end) continue;
    const part = entry.node.data.slice(Math.max(0, start - entry.start), end - entry.start);
    const block = entry.node.parentElement?.closest(BLOCK_SELECTOR) ?? null;
    if (out && block !== prevBlock && !/\s$/.test(out) && !/^\s/.test(part)) out += " ";
    out += part;
    prevBlock = block;
  }
  return out;
}

function computeSelection(): SelectionReport | null {
  const body = document.body;
  const sel = window.getSelection();
  if (!body || !sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (isEditableNode(range.startContainer) || isEditableNode(range.endContainer)) return null;
  const corpus = buildCorpus(body);
  const s0 = offsetIn(corpus, body, range.startContainer, range.startOffset);
  const e0 = Math.max(s0, offsetIn(corpus, body, range.endContainer, range.endOffset));
  const raw = corpus.text.slice(s0, e0);
  const selected = raw.trim();
  if (!selected) return null;
  const lead = raw.length - raw.trimStart().length;
  const start = s0 + lead;
  const end = start + selected.length;
  const qc = quoteContextFromText(corpus.text, start, end, selected);
  if (!qc.quote) return null;
  const compactQuote = compactString(qc.quote);
  const compactStart = compactPosOfOrig(corpus, start);
  const occurrence = occurrenceAtCompact(corpus.compact, compactQuote, compactStart);
  const rect = selectionRect(range);
  const readable = readableText(corpus, start, start + qc.quote.length).trim();
  return {
    quote: truncateUtf8(readable || qc.quote, MAX_QUOTE_BYTES),
    prefix: qc.prefix,
    suffix: qc.suffix,
    occurrence,
    rect,
    visible: isRectVisible(range.startContainer.parentElement, rect),
  };
}

/** Where a stored quote is now, or null when the page no longer has it. */
export function quoteRect(ref: QuoteRef): Rect | null {
  if (!document.body) return null;
  const corpus = buildCorpus(document.body);
  // Whitespace differs between the readable quote and the page's text nodes, so compare without it.
  const before = compactString(ref.prefix);
  const hit = locateQuote(corpus.compact, {
    quote: compactString(ref.quote),
    prefix: before,
    suffix: compactString(ref.suffix),
    occurrence: ref.occurrence,
  });
  if (!hit) return null;
  const at = (orig: number) => corpus.nodes.find((n) => orig >= n.start && orig < n.end);
  const start = corpus.compactOrig[hit.start]!;
  const end = corpus.compactOrig[hit.end - 1]!;
  const from = at(start);
  const to = at(end);
  if (!from || !to) return null;
  const range = document.createRange();
  range.setStart(from.node, start - from.start);
  range.setEnd(to.node, end - to.start + 1);
  return selectionRect(range);
}

let lastSentSelection = false;
let settleTimer: number | null = null;
let lastRectSentAt = 0;

function sendSelectionOrClear(): void {
  if (!DOC_ID) return;
  const report = computeSelection();
  if (report) {
    lastSentSelection = true;
    lastRectSentAt = Date.now();
    post({ type: "vst:selection", ...report });
    return;
  }
  if (lastSentSelection) {
    lastSentSelection = false;
    post({
      type: "vst:selection",
      quote: "",
      prefix: "",
      suffix: "",
      occurrence: 0,
      rect: { x: 0, y: 0, width: 0, height: 0 },
      visible: false,
    });
  }
}

export function onSelectionChange(): void {
  if (settleTimer != null) window.clearTimeout(settleTimer);
  settleTimer = window.setTimeout(() => {
    settleTimer = null;
    sendSelectionOrClear();
  }, SELECTION_SETTLE_MS);
}

let rectRaf: number | null = null;
let rectTrailing: number | null = null;

/** Re-report the live selection's position after a scroll or resize (throttled, with a trailing update). */
export function scheduleRectUpdate(): void {
  if (rectRaf != null) return;
  rectRaf = requestAnimationFrame(() => {
    rectRaf = null;
    if (!DOC_ID || !lastSentSelection) return;
    const wait = RECT_THROTTLE_MS - (Date.now() - lastRectSentAt);
    if (wait > 0) {
      if (rectTrailing == null) {
        rectTrailing = window.setTimeout(() => {
          rectTrailing = null;
          scheduleRectUpdate();
        }, wait);
      }
      return;
    }
    const report = computeSelection();
    if (!report) return;
    lastRectSentAt = Date.now();
    post({ type: "vst:selection", ...report });
  });
}
