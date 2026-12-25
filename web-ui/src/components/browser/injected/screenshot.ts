/**
 * DOM → SVG `foreignObject` → PNG. The SVG must be well-formed XML (`XMLSerializer`, never `innerHTML`),
 * self-contained (an SVG image loads nothing) and loaded from a `data:` URL (WebKit taints `blob:` ones).
 */
import { setStyles } from "./dom";

const JOB_TIMEOUT_MS = 8000;
/** Fetching resources stops here so rendering still fits in the job. */
const INLINE_TIMEOUT_MS = 5000;
const MAX_INLINE_BYTES = 10 * 1024 * 1024;
const MAX_PNG_BYTES = 5 * 1024 * 1024;
const MAX_SIDE_PX = 8192;
const MAX_AREA_PX = 16_000_000;
const MAX_PAGE_HEIGHT = 16_000;
const EMPTY_GIF = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const DROP_TAGS = new Set(["script", "noscript", "template", "style", "link", "meta", "base", "title", "source"]);
const BOX_TAGS = new Set(["iframe", "video", "object", "embed"]);
const CSS_URL = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)'"\s]*))\s*\)/g;
const FREEZE_CSS =
  "*,*::before,*::after{animation-delay:-3600s!important;animation-iteration-count:1!important;" +
  "animation-fill-mode:forwards!important;animation-play-state:paused!important;transition:none!important;}" +
  "::-webkit-scrollbar{display:none}";

class Inliner {
  private used = 0;
  private readonly cache = new Map<string, Promise<string | null>>();
  private readonly abort = new AbortController();
  private readonly timer = window.setTimeout(() => this.abort.abort(), INLINE_TIMEOUT_MS);

  dispose(): void {
    window.clearTimeout(this.timer);
    this.abort.abort();
  }

  async response(url: string): Promise<Response | null> {
    try {
      const res = await fetch(url, { credentials: "same-origin", signal: this.abort.signal });
      return res.ok ? res : null;
    } catch {
      return null; // cross-origin, blocked by CSP, or out of time: the picture goes without it
    }
  }

  dataUrl(url: string): Promise<string | null> {
    if (url.startsWith("data:")) return Promise.resolve(url);
    let hit = this.cache.get(url);
    if (!hit) {
      hit = this.load(url);
      this.cache.set(url, hit);
    }
    return hit;
  }

  private async load(url: string): Promise<string | null> {
    const res = await this.response(url);
    const blob = await res?.blob().catch(() => null);
    if (!blob || this.used + blob.size > MAX_INLINE_BYTES) return null;
    this.used += blob.size;
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  }

  /** Replace every `url(…)` with inlined data (or nothing). `#fragment` references stay. */
  async css(text: string, base: string): Promise<string> {
    const found = Array.from(text.matchAll(CSS_URL), (m) => m[1] ?? m[2] ?? m[3] ?? "");
    const resolved = new Map<string, string>();
    await Promise.all(
      found.map(async (raw) => {
        if (!raw || raw.startsWith("#") || raw.startsWith("data:")) return;
        resolved.set(raw, (await this.dataUrl(absolute(raw, base))) ?? "");
      }),
    );
    return text.replace(CSS_URL, (whole, a?: string, b?: string, c?: string) => {
      const next = resolved.get(a ?? b ?? c ?? "");
      return next === undefined ? whole : `url("${next}")`;
    });
  }
}

function absolute(raw: string, base: string): string {
  try {
    return new URL(raw, base).href;
  } catch {
    return raw;
  }
}

/** `vh` would resolve against the SVG's height (the whole page); pin it to the real viewport. */
function fixViewportUnits(css: string): string {
  return css.replace(
    /(?<=[\s:(,])(-?\d*\.?\d+)[dsl]?vh\b/g,
    (_, n: string) => `${(Number(n) * window.innerHeight) / 100}px`,
  );
}

async function sheetCss(sheet: CSSStyleSheet, inliner: Inliner, depth: number): Promise<string> {
  if (sheet.disabled || depth > 3) return "";
  const base = sheet.href ?? document.baseURI;
  let css = "";
  try {
    for (const rule of Array.from(sheet.cssRules)) {
      if (rule instanceof CSSImportRule) {
        if (rule.styleSheet) css += await sheetCss(rule.styleSheet, inliner, depth + 1);
      } else {
        css += await inliner.css(fixViewportUnits(rule.cssText), base);
      }
      css += "\n";
    }
  } catch {
    // Cross-origin sheet: readable only if the server allows CORS (web fonts usually do).
    const res = sheet.href ? await inliner.response(sheet.href) : null;
    const text = await res?.text().catch(() => "");
    css = text ? await inliner.css(fixViewportUnits(text), base) : "";
  }
  const media = sheet.media?.mediaText;
  return media && media !== "all" ? `@media ${media}{${css}}` : css;
}

function paintToDataUrl(source: HTMLImageElement | HTMLCanvasElement, width: number, height: number): string | null {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.min(MAX_SIDE_PX, width));
    canvas.height = Math.max(1, Math.min(MAX_SIDE_PX, height));
    canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } catch {
    return null; // tainted
  }
}

/** An inert copy of the page carrying the live state markup alone does not have. */
async function cloneDocument(inliner: Inliner): Promise<HTMLElement> {
  // A separate document: no custom element upgrades, no loads, no page observers.
  const inert = document.implementation.createHTMLDocument("");
  const root = document.documentElement;
  const clone = inert.importNode(root, true) as HTMLElement;
  const originals = [root, ...Array.from(root.querySelectorAll("*"))];
  const copies = [clone, ...Array.from(clone.querySelectorAll<HTMLElement>("*"))];
  const jobs: Promise<void>[] = [];
  const after: Array<() => void> = [];
  const scroller = document.scrollingElement ?? root;

  originals.forEach((original, i) => {
    const copy = copies[i]!;
    const tag = original.localName;
    if (DROP_TAGS.has(tag)) {
      after.push(() => copy.remove());
      return;
    }
    for (const attr of Array.from(copy.attributes)) {
      // `@click`, `:class`, `x-on:click`… are legal HTML and fatal XML.
      if (!attr.namespaceURI && (attr.name === "xmlns" || !/^[A-Za-z_][\w.-]*$/.test(attr.name))) {
        copy.removeAttributeNode(attr);
      }
    }
    const style = window.getComputedStyle(original);
    const rect = original.getBoundingClientRect();
    const size = { width: `${rect.width}px`, height: `${rect.height}px` };

    if (style.position === "fixed" && style.display !== "none") {
      // Pin to where it is on screen now, relative to the box that will contain it.
      let anchor = original.parentElement;
      while (anchor && anchor !== root && window.getComputedStyle(anchor).position === "static") anchor = anchor.parentElement;
      const origin =
        anchor && anchor !== root ? anchor.getBoundingClientRect() : { left: -window.scrollX, top: -window.scrollY };
      setStyles(copy, {
        position: "absolute",
        left: `${rect.left - origin.left}px`,
        top: `${rect.top - origin.top}px`,
        right: "auto",
        bottom: "auto",
        margin: "0",
        "box-sizing": "border-box",
        ...size,
      });
    }
    if (original !== root && original !== scroller && (original.scrollTop || original.scrollLeft)) {
      for (const child of Array.from(copy.children)) {
        setStyles(child, { translate: `${-original.scrollLeft}px ${-original.scrollTop}px` });
      }
    }

    // `:link` does not match inside an SVG image: carry the link's look inline.
    if (original instanceof HTMLAnchorElement && original.hasAttribute("href")) {
      setStyles(copy, {
        color: style.color,
        "text-decoration-line": style.textDecorationLine,
        "text-decoration-style": style.textDecorationStyle,
        "text-decoration-color": style.textDecorationColor,
      });
    }

    if (original instanceof HTMLInputElement) {
      if (original.type === "password") copy.removeAttribute("value");
      else if (original.type === "checkbox" || original.type === "radio") copy.toggleAttribute("checked", original.checked);
      else if (original.type !== "file") copy.setAttribute("value", original.value);
    } else if (original instanceof HTMLTextAreaElement) {
      copy.textContent = original.value;
    } else if (original instanceof HTMLOptionElement) {
      copy.toggleAttribute("selected", original.selected);
    } else if (original instanceof HTMLCanvasElement) {
      const data = paintToDataUrl(original, original.width, original.height);
      if (data) after.push(() => copy.replaceWith(asImage(inert, copy, data, size)));
    } else if (original instanceof HTMLImageElement) {
      copy.removeAttribute("srcset");
      copy.removeAttribute("sizes");
      copy.removeAttribute("loading");
      setStyles(copy, { ...size, "box-sizing": "border-box" });
      const src = original.currentSrc || original.src;
      jobs.push(
        (src ? inliner.dataUrl(src) : Promise.resolve(null)).then((data) => {
          const painted = data ?? paintToDataUrl(original, original.naturalWidth, original.naturalHeight);
          copy.setAttribute("src", painted ?? EMPTY_GIF);
        }),
      );
    } else if (BOX_TAGS.has(tag)) {
      after.push(() => {
        const box = inert.createElement("div");
        box.style.cssText = copy.style.cssText;
        setStyles(box, {
          display: style.display === "inline" ? "inline-block" : style.display,
          border: style.border,
          margin: style.margin,
          "box-sizing": "border-box",
          ...size,
        });
        copy.replaceWith(box);
      });
    } else if (tag === "image") {
      const href = original.getAttribute("href") ?? original.getAttributeNS("http://www.w3.org/1999/xlink", "href");
      if (href) {
        jobs.push(
          inliner.dataUrl(absolute(href, document.baseURI)).then((data) => {
            copy.removeAttributeNS("http://www.w3.org/1999/xlink", "href");
            copy.setAttribute("href", data ?? EMPTY_GIF);
          }),
        );
      }
    }
    const inline = copy.getAttribute("style");
    if (inline && /url\(|vh\b/.test(inline)) {
      jobs.push(
        inliner.css(fixViewportUnits(copy.style.cssText), document.baseURI).then((css) => {
          copy.style.cssText = css;
        }),
      );
    }
    if (tag.includes(":")) {
      after.push(() => {
        const span = inert.createElement("span");
        span.append(...Array.from(copy.childNodes));
        copy.replaceWith(span);
      });
    }
  });

  await Promise.all(jobs);
  // Deepest first, so a replaced parent never strands a pending child replacement.
  for (let i = after.length - 1; i >= 0; i--) after[i]!();

  const comments = inert.createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
  const stale: Node[] = [];
  while (comments.nextNode()) stale.push(comments.currentNode);
  for (const node of stale) node.parentNode?.removeChild(node);
  return clone;
}

function asImage(doc: Document, from: HTMLElement, src: string, size: Record<string, string>): HTMLImageElement {
  const img = doc.createElement("img");
  for (const attr of Array.from(from.attributes)) {
    if (attr.name === "id" || attr.name === "class") img.setAttribute(attr.name, attr.value);
  }
  img.style.cssText = from.style.cssText;
  setStyles(img, size);
  img.setAttribute("src", src);
  return img;
}

function canvasColor(): string {
  for (const el of [document.documentElement, document.body]) {
    const color = el ? window.getComputedStyle(el).backgroundColor : "";
    if (color && color !== "transparent" && color !== "rgba(0, 0, 0, 0)") return color;
  }
  return "#ffffff";
}

async function buildSvg(inliner: Inliner, width: number, height: number): Promise<string> {
  const clone = await cloneDocument(inliner);
  const sheets = [...Array.from(document.styleSheets), ...(document.adoptedStyleSheets ?? [])];
  let css = "";
  for (const sheet of sheets) css += await sheetCss(sheet, inliner, 0);

  const doc = clone.ownerDocument;
  const style = doc.createElement("style");
  style.textContent = css + FREEZE_CSS;
  (clone.querySelector("head") ?? clone).appendChild(style);

  // The copy's `<html>` is not a root element: give it the real box so percentages and margins agree.
  const htmlStyle = window.getComputedStyle(document.documentElement);
  setStyles(clone, { width: `${document.documentElement.clientWidth}px`, height: htmlStyle.height });
  if (htmlStyle.display === "block") setStyles(clone, { display: "flow-root" });
  const body = clone.querySelector("body");
  if (body && document.body) setStyles(body, { height: window.getComputedStyle(document.body).height });

  const serializer = new XMLSerializer();
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  // `rem` resolves against the SVG root.
  setStyles(svg, { "font-size": htmlStyle.fontSize, "font-family": htmlStyle.fontFamily, color: htmlStyle.color });
  const foreign = doc.createElementNS("http://www.w3.org/2000/svg", "foreignObject");
  foreign.setAttribute("width", "100%");
  foreign.setAttribute("height", "100%");
  foreign.appendChild(clone);
  svg.appendChild(foreign);
  return (
    serializer
      .serializeToString(svg)
      // Characters XML cannot carry (controls, lone surrogates).
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
  );
}

function loadSvg(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    let cspBlocked = false;
    const onViolation = (e: SecurityPolicyViolationEvent) => {
      if (e.blockedURI.startsWith("data")) cspBlocked = true;
    };
    document.addEventListener("securitypolicyviolation", onViolation);
    const done = () => document.removeEventListener("securitypolicyviolation", onViolation);
    const img = new Image();
    img.onload = () => {
      done();
      resolve(img);
    };
    img.onerror = () => {
      // The violation event is queued separately from the image error.
      window.setTimeout(() => {
        done();
        reject(
          new Error(
            cspBlocked
              ? "screenshot failed: the page's CSP blocks data: images"
              : "screenshot failed: the browser could not render the page as an image",
          ),
        );
      }, 50);
    };
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });
}

async function render(el: Element | null, full: boolean): Promise<string> {
  const root = document.documentElement;
  const pageW = Math.max(root.scrollWidth, window.innerWidth, 1);
  const width = full || el ? pageW : Math.max(window.innerWidth, 1);
  const height = Math.min(MAX_PAGE_HEIGHT, Math.max(root.scrollHeight, window.innerHeight, 1));
  let crop = { x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight };
  if (el) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) throw new Error("screenshot failed: the element has no size");
    crop = { x: rect.left + window.scrollX, y: rect.top + window.scrollY, width: rect.width, height: rect.height };
  } else if (full) {
    crop = { x: 0, y: 0, width, height };
  }
  const background = canvasColor();

  const inliner = new Inliner();
  let svg: string;
  try {
    svg = await buildSvg(inliner, width, height);
  } finally {
    inliner.dispose();
  }
  const img = await loadSvg(svg);
  // WebKit fires `load` before images and fonts inside the SVG are decoded.
  await new Promise((resolve) => window.setTimeout(resolve, 150));

  const cropW = Math.max(1, crop.width);
  const cropH = Math.max(1, crop.height);
  let scale = Math.min(
    window.devicePixelRatio || 1,
    2,
    MAX_SIDE_PX / cropW,
    MAX_SIDE_PX / cropH,
    Math.sqrt(MAX_AREA_PX / (cropW * cropH)),
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(cropW * scale));
    canvas.height = Math.max(1, Math.round(cropH * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("screenshot failed: canvas unavailable");
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, -crop.x * scale, -crop.y * scale, width * scale, height * scale);
    const dataUrl = canvas.toDataURL("image/png");
    const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    if (!dataUrl.startsWith("data:image/png") || !base64) break;
    if ((base64.length / 4) * 3 <= MAX_PNG_BYTES) return base64;
    scale *= 0.7;
  }
  throw new Error("screenshot failed: could not produce a PNG under 5 MiB");
}

/** Base64 PNG of the viewport, the whole page (`full`) or one element. Rejects with the real reason. */
export function captureElementPng(el: Element | null, full: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("screenshot failed: timed out after 8 s")), JOB_TIMEOUT_MS);
    render(el, full)
      .then(resolve, reject)
      .finally(() => window.clearTimeout(timer));
  });
}
