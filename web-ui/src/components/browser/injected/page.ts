/**
 * The bridge side of commenting on a page: what is at a point, where a marked thing is now, a picture of the
 * viewport, and a `vst:changed` push once the parent has asked about the page.
 */
import { isPassword } from "./dom";
import { MAX_LOCATE_ITEMS, type FrameRect, type PageElement, type PageHit, type PageLocator, type PageStep } from "./pageProtocol";
import { captureElementPng } from "./screenshot";
import { quoteRect } from "./selection";
import { post } from "./transport";

const CHANGED_THROTTLE_MS = 100;
const MAX_NAME = 80;
const MAX_SNIPPET = 300;

// ── Describing an element ────────────────────────────────────────────────────

const ROLE_BY_TAG: Record<string, string> = {
  a: "Link",
  button: "Button",
  img: "Image",
  svg: "Image",
  input: "Field",
  select: "Field",
  textarea: "Field",
  table: "Table",
  ul: "List",
  ol: "List",
  li: "Item",
  nav: "Navigation",
  header: "Header",
  footer: "Footer",
  h1: "Heading",
  h2: "Heading",
  h3: "Heading",
  h4: "Heading",
  h5: "Heading",
  h6: "Heading",
  p: "Text",
  span: "Text",
  canvas: "Canvas",
  video: "Video",
  iframe: "Frame",
};

const clip = (s: string | null | undefined, max: number): string => (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function roleOf(el: Element): string {
  return clip(el.getAttribute("role"), 40) || ROLE_BY_TAG[el.localName] || "Section";
}

function nameOf(el: Element): string {
  if (el === document.body) return "Page";
  const attr = (n: string) => clip(el.getAttribute(n), MAX_NAME);
  const labelled = (el as HTMLInputElement).labels?.[0]?.textContent;
  const own = el.children.length > 3 || isPassword(el) ? "" : clip(el.textContent, MAX_NAME);
  return attr("aria-label") || attr("alt") || clip(labelled, MAX_NAME) || attr("title") || attr("placeholder") || own || roleOf(el);
}

function selectorOf(el: Element): string {
  const parts: string[] = [];
  for (let cur: Element | null = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
    if (cur.id && document.querySelectorAll(`#${CSS.escape(cur.id)}`).length === 1) {
      return [`#${CSS.escape(cur.id)}`, ...parts].join(" > ");
    }
    let nth = 1;
    for (let s = cur.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === cur.localName) nth += 1;
    parts.unshift(`${CSS.escape(cur.localName)}:nth-of-type(${nth})`);
  }
  return ["body", ...parts].join(" > ");
}

/** The opening tag, without values the user typed. */
function snippetOf(el: Element): string {
  const attrs = Array.from(el.attributes)
    .filter((a) => a.name !== "value")
    .map((a) => ` ${a.name}="${a.value.slice(0, 80)}"`)
    .join("");
  return `<${el.localName}${attrs}>`.slice(0, MAX_SNIPPET);
}

function rectOf(el: Element): FrameRect {
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function describe(el: Element): PageHit {
  const element: PageElement = {
    name: nameOf(el),
    role: roleOf(el),
    selector: selectorOf(el),
    ...(el.id ? { id: el.id.slice(0, 128) } : {}),
    snippet: snippetOf(el),
  };
  return { rect: rectOf(el), element };
}

// ── Finding elements ─────────────────────────────────────────────────────────

function holds(el: Element, box: FrameRect): boolean {
  const r = el.getBoundingClientRect();
  return r.left <= box.x && r.top <= box.y && r.right >= box.x + box.width && r.bottom >= box.y + box.height;
}

function hit(x: number, y: number, width: number, height: number): PageHit | null {
  const box = width || height;
  let el = document.elementFromPoint(x + width / 2, y + height / 2);
  while (box && el && el !== document.body && !holds(el, { x, y, width, height })) el = el.parentElement;
  // Over nothing in particular, pointing outlines the whole page; a drawn box still belongs to the body.
  if (!el || (!box && (el === document.body || el === document.documentElement))) return null;
  return describe(el === document.documentElement ? document.body : el);
}

const shown = (el: Element): boolean => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && window.getComputedStyle(el).visibility !== "hidden";
};

function query(selector: string): Element | null {
  try {
    return document.querySelector(selector);
  } catch {
    return null;
  }
}

function step(selector: string | null, dir: PageStep): PageHit | null {
  const from = selector ? query(selector) : null;
  let next: Element | undefined;
  if (!from || from === document.body) {
    const top = Array.from(document.body.children).filter(shown);
    next = dir === "parent" ? undefined : dir === "prev" ? top[top.length - 1] : top[0];
  } else if (dir === "parent") {
    next = from.parentElement === document.body ? undefined : (from.parentElement ?? undefined);
  } else if (dir === "child") {
    next = Array.from(from.children).find(shown);
  } else {
    const along = dir === "next" ? "nextElementSibling" : "previousElementSibling";
    let s = from[along];
    while (s && !shown(s)) s = s[along];
    next = s ?? undefined;
  }
  return next ? describe(next) : null;
}

function locate(item: PageLocator): FrameRect | null {
  if ("quote" in item) return quoteRect(item);
  const el = query(item.selector);
  return el && shown(el) ? rectOf(el) : null;
}

// ── Scrolling ────────────────────────────────────────────────────────────────

function scrollAt(dx: number, dy: number, x: number, y: number): void {
  for (let el = document.elementFromPoint(x, y); el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const style = window.getComputedStyle(el);
    const canY = dy !== 0 && el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(style.overflowY);
    const canX = dx !== 0 && el.scrollWidth > el.clientWidth && /(auto|scroll)/.test(style.overflowX);
    if (canY || canX) {
      el.scrollBy({ left: dx, top: dy, behavior: "instant" as ScrollBehavior });
      return;
    }
  }
  window.scrollBy({ left: dx, top: dy, behavior: "instant" as ScrollBehavior });
}

function reveal(target: PageLocator, part?: FrameRect): void {
  if ("quote" in target) {
    const r = quoteRect(target);
    if (r) window.scrollBy({ top: r.y - window.innerHeight / 3, behavior: "instant" as ScrollBehavior });
    return;
  }
  const el = query(target.selector);
  if (!el) return;
  // Centring something taller than the window shows its middle: show where it starts.
  const block = el.getBoundingClientRect().height > window.innerHeight ? "start" : "center";
  el.scrollIntoView?.({ block, inline: "nearest" });
  if (!part) return;
  const middle = el.getBoundingClientRect().top + num(part.y) + num(part.height) / 2;
  window.scrollBy({ top: middle - window.innerHeight / 2, behavior: "instant" as ScrollBehavior });
}

// ── Change push ──────────────────────────────────────────────────────────────

let watching = false;
let changedTimer: number | null = null;

function changed(): void {
  if (changedTimer != null) return;
  changedTimer = window.setTimeout(() => {
    changedTimer = null;
    post({ type: "vst:changed" });
  }, CHANGED_THROTTLE_MS);
}

function watch(): void {
  if (watching) return;
  watching = true;
  window.addEventListener("scroll", changed, { passive: true, capture: true });
  window.addEventListener("resize", changed);
  new MutationObserver(changed).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
}

// ── Requests ─────────────────────────────────────────────────────────────────

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export async function handlePageRequest(m: Record<string, unknown>): Promise<Record<string, unknown>> {
  watch();
  switch (m.op) {
    case "hit":
      return { hit: hit(num(m.x), num(m.y), num(m.width), num(m.height)) };
    case "step":
      return { hit: step(typeof m.selector === "string" ? m.selector : null, m.dir as PageStep) };
    case "locate":
      return { rects: (Array.isArray(m.items) ? (m.items as PageLocator[]).slice(0, MAX_LOCATE_ITEMS) : []).map(locate) };
    case "crop":
      return { png: await captureElementPng(null, false) };
    case "scrollBy":
      scrollAt(num(m.dx), num(m.dy), num(m.x), num(m.y));
      return {};
    case "reveal":
      if (m.target) reveal(m.target as PageLocator, m.part as FrameRect | undefined);
      return {};
    default:
      throw new Error("unsupported page request");
  }
}

/** ⇧⌘C / Ctrl+Shift+C pressed inside the page: the parent toggles Comment. */
export function onCommentKey(event: KeyboardEvent): void {
  if (!event.shiftKey || event.altKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "c") return;
  event.preventDefault();
  post({ type: "vst:comment-key" });
}
