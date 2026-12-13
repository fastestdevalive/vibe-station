import type { HastNode } from "./rehypeFindMarks";

/** A just-revealed range of a block's markdown source (block-local offsets) and when it was revealed (ms, timeline). */
export interface FreshRange {
  from: number;
  to: number;
  at: number;
}

/** Elements whose text never fades per word (MINIMAL-UI M11): code blocks and tables appear as they stream. */
const NO_FADE = new Set(["pre", "table"]);

const FRESH_CLASS = "vs-fresh";

interface Positioned extends HastNode {
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

/**
 * The markdown-source offset of each character of a text node. A text node's value is its source slice minus what
 * markdown consumed (escapes, entities' extra characters, continuation-line indentation, inline code backticks), in
 * order, so a greedy subsequence walk aligns them; a character with no match takes the last aligned offset.
 */
export function alignOffsets(value: string, source: string, start: number, end: number): number[] {
  const out = new Array<number>(value.length);
  let j = start;
  for (let i = 0; i < value.length; i++) {
    let k = j;
    while (k < end && source[k] !== value[i]) k++;
    if (k < end) {
      out[i] = k;
      j = k + 1;
    } else {
      out[i] = Math.max(start, j - 1);
    }
  }
  return out;
}

function freshNode(value: string, at: number): HastNode {
  return { type: "element", tagName: "span", properties: { className: [FRESH_CLASS], dataVsAt: String(at) }, children: [{ type: "text", value }] };
}

/**
 * Rehype plugin (MINIMAL-UI M11 soft fade): wraps the text revealed by each fresh step in
 * `<span class="vs-fresh" data-vs-at="{at}">`, one span per text node per step (not per word: a catch-up burst stays a
 * handful of spans). It runs BEFORE find marks, which split text nodes and drop their source positions; marks then
 * nest the spans' text as usual. Text with no source position, inside code blocks or tables, is left alone. The
 * markdown source is the vfile's value (react-markdown passes it through), so offsets are exact.
 */
export function rehypeFreshWords(ranges: readonly FreshRange[]): () => (tree: HastNode, file?: { value?: unknown }) => void {
  return () => (tree, file) => {
    if (!ranges.length) return;
    const source = typeof file?.value === "string" ? file.value : null;
    const lo = Math.min(...ranges.map((r) => r.from));
    const walk = (parent: HastNode) => {
      const kids = parent.children;
      if (!kids) return;
      for (let i = kids.length - 1; i >= 0; i--) {
        const child = kids[i] as Positioned;
        if (child.type === "element") {
          if (!NO_FADE.has(child.tagName ?? "")) walk(child);
          continue;
        }
        if (child.type !== "text" || !child.value) continue;
        const s = child.position?.start?.offset;
        const e = child.position?.end?.offset;
        if (s == null || e == null || e <= lo) continue;
        if (!ranges.some((r) => r.from < e && r.to > s)) continue;
        const value = child.value;
        const offsets =
          source != null
            ? alignOffsets(value, source, s, e)
            : Array.from({ length: value.length }, (_, k) => Math.max(s, e - (value.length - k)));
        const stepOf = (k: number) => {
          const off = offsets[k]!;
          for (let r = ranges.length - 1; r >= 0; r--) if (ranges[r]!.from <= off && off < ranges[r]!.to) return r;
          return -1;
        };
        const pieces: HastNode[] = [];
        let runStart = 0;
        let runStep = stepOf(0);
        for (let k = 1; k <= value.length; k++) {
          const step = k < value.length ? stepOf(k) : -2;
          if (step === runStep) continue;
          const text = value.slice(runStart, k);
          pieces.push(runStep >= 0 ? freshNode(text, ranges[runStep]!.at) : { type: "text", value: text });
          runStart = k;
          runStep = step;
        }
        if (pieces.length === 1 && pieces[0]!.type === "text") continue;
        kids.splice(i, 1, ...pieces);
      }
    };
    walk(tree);
  };
}

/** Animations started per fresh span: the reveal time they were pinned to. */
const started = new WeakMap<Element, { at: number; anim: Animation }>();

/**
 * Pin every fresh span's fade to its reveal time (Web Animations, opacity + filter: compositor-run). A span React
 * re-created mid-fade (a re-parse restructured its paragraph) resumes at the same point; a span React reused for a
 * newer word gets a new fade from that word's time. Never replays: text older than the fade is never wrapped.
 */
export function syncFreshAnimations(root: ParentNode | null, tokens: () => { streamFade: number; streamBlur: string }): void {
  if (!root) return;
  const spans = root.querySelectorAll<HTMLElement>(`.${FRESH_CLASS}`);
  if (spans.length === 0) return;
  let t: { streamFade: number; streamBlur: string } | null = null;
  const tl = typeof document !== "undefined" ? document.timeline?.currentTime : null;
  const now = tl != null ? Number(tl) : performance.now();
  for (const el of Array.from(spans)) {
    const at = Number(el.dataset.vsAt);
    const rec = started.get(el);
    if (rec?.at === at) continue;
    rec?.anim.cancel();
    t ??= tokens();
    if (!Number.isFinite(at) || t.streamFade <= 0 || now - at >= t.streamFade || typeof el.animate !== "function") {
      started.delete(el);
      continue;
    }
    const anim = el.animate(
      [
        { opacity: 0, filter: `blur(${t.streamBlur})` },
        { opacity: 1, filter: "blur(0px)" },
      ],
      { duration: t.streamFade, easing: "ease-out", fill: "backwards" },
    );
    anim.startTime = at;
    started.set(el, { at, anim });
  }
}
