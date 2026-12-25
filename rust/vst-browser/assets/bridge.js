"use strict";
(() => {
  var __defProp = Object.defineProperty;
  var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
  var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

  // src/components/browser/injected/console.ts
  var MAX_CONSOLE_ENTRIES = 1e3;
  var consoleBuffer = [];
  var consoleSeq = 0;
  var consoleHooked = false;
  function consoleArgToString(value) {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
    if (value === void 0) return "undefined";
    if (value === null) return "null";
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
    if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
    try {
      const json = JSON.stringify(value);
      if (typeof json === "string") return json;
    } catch {
    }
    try {
      return String(value);
    } catch {
      return "[value]";
    }
  }
  function pushConsole(level, args) {
    consoleSeq += 1;
    const text = args.map(consoleArgToString).join(" ").slice(0, 4e3);
    consoleBuffer.push({ seq: consoleSeq, level, text });
    if (consoleBuffer.length > MAX_CONSOLE_ENTRIES) consoleBuffer.shift();
  }
  function installConsoleHooks() {
    if (consoleHooked) return;
    consoleHooked = true;
    const levels = ["log", "info", "warn", "error", "debug"];
    for (const level of levels) {
      try {
        const original = console[level];
        if (typeof original !== "function") continue;
        console[level] = ((...args) => {
          pushConsole(level, args);
          try {
            original.apply(console, args);
          } catch {
          }
        });
      } catch {
      }
    }
    window.addEventListener("error", (event) => {
      const message = event && typeof event.message === "string" ? event.message : "Script error";
      pushConsole("error", [message]);
    });
    window.addEventListener("unhandledrejection", (event) => {
      pushConsole("error", ["Unhandled rejection:", event?.reason ?? "unknown"]);
    });
  }
  function readConsole(level, since) {
    const min = typeof since === "number" && Number.isFinite(since) ? since : 0;
    return consoleBuffer.filter((entry) => entry.seq > min && (!level || entry.level === level));
  }

  // src/components/browser/injected/dom.ts
  var HIDDEN_VALUE = "[hidden]";
  function isPassword(el) {
    return el instanceof HTMLInputElement && el.type === "password";
  }
  function setStyles(el, styles) {
    const style = el.style;
    for (const [name, value] of Object.entries(styles)) style.setProperty(name, value);
  }
  function isRectVisible(el, rect) {
    let left = 0;
    let top = 0;
    let right = window.innerWidth;
    let bottom = window.innerHeight;
    for (let cur = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      const style = window.getComputedStyle(cur);
      if (style.position === "fixed") break;
      if (/(auto|scroll|hidden|clip)/.test(`${style.overflowX} ${style.overflowY}`)) {
        const r = cur.getBoundingClientRect();
        left = Math.max(left, r.left);
        top = Math.max(top, r.top);
        right = Math.min(right, r.right);
        bottom = Math.min(bottom, r.bottom);
      }
    }
    return rect.x + rect.width >= left && rect.x <= right && rect.y + rect.height >= top && rect.y <= bottom;
  }

  // src/components/browser/injected/transport.ts
  var injected = window;
  function readDocId() {
    if (typeof injected.__VST_DOC_ID__ === "string" && injected.__VST_DOC_ID__) return injected.__VST_DOC_ID__;
    const content = document.querySelector('meta[name="vst-doc-id"]')?.getAttribute("content");
    return content || null;
  }
  var DOC_ID = readDocId();
  var TARGET_ORIGIN = typeof injected.__VST_TARGET_ORIGIN__ === "string" ? injected.__VST_TARGET_ORIGIN__ : injected.__VST_TARGET_ORIGIN__ === null ? null : void 0;
  var PARENT_ORIGINS = Array.isArray(injected.__VST_PARENT_ORIGINS__) ? injected.__VST_PARENT_ORIGINS__.filter((o) => typeof o === "string" && o !== "" && o !== "*") : [];
  var PARENT_WIN = window.parent;
  var IS_FRAMED = !!PARENT_WIN && PARENT_WIN !== window;
  function initialReplyOrigins() {
    const ancestors = window.location.ancestorOrigins;
    const actual = ancestors && ancestors.length > 0 ? ancestors[0] : void 0;
    if (actual !== void 0) {
      const list = PARENT_ORIGINS.includes(actual) ? [actual] : [];
      return { allowed: list, reply: list };
    }
    return { allowed: PARENT_ORIGINS, reply: PARENT_ORIGINS };
  }
  var origins = initialReplyOrigins();
  var replyOrigins = origins.reply;
  function acceptMessage(event) {
    if (!IS_FRAMED) return event.source === window;
    if (event.source !== PARENT_WIN || !origins.allowed.includes(event.origin)) return false;
    replyOrigins = [event.origin];
    return true;
  }
  function post(msg) {
    if (!DOC_ID) return;
    const payload = { ...msg, docId: DOC_ID };
    if (IS_FRAMED) {
      for (const origin of replyOrigins) {
        try {
          PARENT_WIN.postMessage(payload, origin);
        } catch {
        }
      }
      return;
    }
    const wk = window.webkit?.messageHandlers?.vstBridge;
    if (wk && typeof wk.postMessage === "function") {
      try {
        wk.postMessage(payload);
        return;
      } catch {
      }
    }
    const vb = window.VstBridge;
    if (vb && typeof vb.postMessage === "function") {
      try {
        vb.postMessage(JSON.stringify(payload));
      } catch {
      }
    }
  }

  // src/components/browser/injected/nav.ts
  var MAX_PATH_CHARS = 4096;
  var LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["localhost", "127.0.0.1", "[::1]"]);
  function pagePath() {
    return `${location.pathname}${location.search}${location.hash}`.slice(0, MAX_PATH_CHARS);
  }
  function toAppUrl(href, listenerOrigin, target) {
    if (target === void 0) return href;
    const url = new URL(href);
    if (url.origin !== listenerOrigin) return href;
    const rest = `${url.search}${url.hash}`;
    if (target === null) return `${url.pathname.replace(/^\/[^/]*/, "") || "/"}${rest}`;
    return `${new URL(target).origin}${url.pathname}${rest}`;
  }
  function toListenerUrl(href, listenerOrigin, target) {
    if (!target) return null;
    let url;
    let app;
    try {
      url = new URL(href);
      app = new URL(target);
    } catch {
      return null;
    }
    const sameHost = url.hostname === app.hostname || LOOPBACK_HOSTS.has(url.hostname) && LOOPBACK_HOSTS.has(app.hostname);
    if (url.protocol !== app.protocol || url.port !== app.port || !sameHost || url.origin === listenerOrigin) return null;
    return `${listenerOrigin}${url.pathname}${url.search}${url.hash}`;
  }
  function popupUrl(href, listenerOrigin, target) {
    try {
      const url = new URL(toAppUrl(href, listenerOrigin, target));
      const web = url.protocol === "http:" || url.protocol === "https:";
      return web && (LOOPBACK_HOSTS.has(url.hostname) || url.hostname === "0.0.0.0") ? url.href : null;
    } catch {
      return null;
    }
  }
  function askForTab(href) {
    const url = IS_FRAMED ? popupUrl(href, location.origin, TARGET_ORIGIN) : null;
    if (url) post({ type: "vst:open", url });
    return url !== null;
  }
  function installPopups() {
    const native = window.open;
    window.open = function(url, target, features) {
      const stays = target === "_self" || target === "_top" || target === "_parent";
      if (url && !stays && askForTab(new URL(url, location.href).href)) return null;
      return native.call(window, url, target, features);
    };
  }
  var appUrl = () => toAppUrl(location.href, location.origin, TARGET_ORIGIN);
  var listenerUrl = (href) => toListenerUrl(href, location.origin, TARGET_ORIGIN);
  function onLinkClick(event) {
    if (event.defaultPrevented || event.button !== 0 || event.shiftKey || event.altKey) return;
    const anchor = event.composedPath().find((t) => t instanceof HTMLAnchorElement && t.hasAttribute("href"));
    if (!anchor || anchor.hasAttribute("download")) return;
    const frameTarget = anchor.getAttribute("target");
    if (event.metaKey || event.ctrlKey || frameTarget === "_blank") {
      if (askForTab(anchor.href)) event.preventDefault();
      return;
    }
    if (frameTarget && frameTarget !== "_self") return;
    const next = listenerUrl(anchor.href);
    if (!next) return;
    event.preventDefault();
    location.assign(next);
  }
  function installNav() {
    let lastHref = location.href;
    const stack = [location.href];
    let index = 0;
    let navigationType = null;
    const send = (kind) => {
      lastHref = location.href;
      post({ type: "vst:nav", pathname: location.pathname, path: pagePath(), kind });
    };
    const track = (kind) => {
      if (kind === "push") {
        stack.splice(index + 1, stack.length, location.href);
        index += 1;
      } else {
        stack[index] = location.href;
      }
      send(kind);
    };
    const traversed = () => {
      if (navigationType === "push") return track("push");
      if (navigationType === "replace") return track("replace");
      if (navigationType !== "traverse") {
        if (stack[index - 1] !== location.href && stack[index + 1] !== location.href) return track("push");
      }
      if (stack[index - 1] === location.href) index -= 1;
      else if (stack[index + 1] === location.href) index += 1;
      else stack[index] = location.href;
      send("pop");
    };
    const navigation = window.navigation;
    navigation?.addEventListener("currententrychange", (e) => {
      navigationType = e.navigationType ?? null;
    });
    for (const method of ["pushState", "replaceState"]) {
      const original = history[method];
      history[method] = function(...args) {
        original.apply(this, args);
        if (method === "pushState") track("push");
        else if (location.href !== lastHref) track("replace");
      };
    }
    window.addEventListener("popstate", () => {
      traversed();
      navigationType = null;
    });
    window.addEventListener("hashchange", () => {
      if (location.href !== lastHref) traversed();
      navigationType = null;
    });
  }

  // src/components/browser/injected/screenshot.ts
  var JOB_TIMEOUT_MS = 8e3;
  var INLINE_TIMEOUT_MS = 5e3;
  var MAX_INLINE_BYTES = 10 * 1024 * 1024;
  var MAX_PNG_BYTES = 5 * 1024 * 1024;
  var MAX_SIDE_PX = 8192;
  var MAX_AREA_PX = 16e6;
  var MAX_PAGE_HEIGHT = 16e3;
  var EMPTY_GIF = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  var DROP_TAGS = /* @__PURE__ */ new Set(["script", "noscript", "template", "style", "link", "meta", "base", "title", "source"]);
  var BOX_TAGS = /* @__PURE__ */ new Set(["iframe", "video", "object", "embed"]);
  var CSS_URL = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)'"\s]*))\s*\)/g;
  var FREEZE_CSS = "*,*::before,*::after{animation-delay:-3600s!important;animation-iteration-count:1!important;animation-fill-mode:forwards!important;animation-play-state:paused!important;transition:none!important;}::-webkit-scrollbar{display:none}";
  var Inliner = class {
    constructor() {
      __publicField(this, "used", 0);
      __publicField(this, "cache", /* @__PURE__ */ new Map());
      __publicField(this, "abort", new AbortController());
      __publicField(this, "timer", window.setTimeout(() => this.abort.abort(), INLINE_TIMEOUT_MS));
    }
    dispose() {
      window.clearTimeout(this.timer);
      this.abort.abort();
    }
    async response(url) {
      try {
        const res = await fetch(url, { credentials: "same-origin", signal: this.abort.signal });
        return res.ok ? res : null;
      } catch {
        return null;
      }
    }
    dataUrl(url) {
      if (url.startsWith("data:")) return Promise.resolve(url);
      let hit2 = this.cache.get(url);
      if (!hit2) {
        hit2 = this.load(url);
        this.cache.set(url, hit2);
      }
      return hit2;
    }
    async load(url) {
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
    async css(text, base) {
      const found = Array.from(text.matchAll(CSS_URL), (m) => m[1] ?? m[2] ?? m[3] ?? "");
      const resolved = /* @__PURE__ */ new Map();
      await Promise.all(
        found.map(async (raw) => {
          if (!raw || raw.startsWith("#") || raw.startsWith("data:")) return;
          resolved.set(raw, await this.dataUrl(absolute(raw, base)) ?? "");
        })
      );
      return text.replace(CSS_URL, (whole, a, b, c) => {
        const next = resolved.get(a ?? b ?? c ?? "");
        return next === void 0 ? whole : `url("${next}")`;
      });
    }
  };
  function absolute(raw, base) {
    try {
      return new URL(raw, base).href;
    } catch {
      return raw;
    }
  }
  function fixViewportUnits(css) {
    return css.replace(
      /(?<=[\s:(,])(-?\d*\.?\d+)[dsl]?vh\b/g,
      (_, n) => `${Number(n) * window.innerHeight / 100}px`
    );
  }
  async function sheetCss(sheet, inliner, depth) {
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
      const res = sheet.href ? await inliner.response(sheet.href) : null;
      const text = await res?.text().catch(() => "");
      css = text ? await inliner.css(fixViewportUnits(text), base) : "";
    }
    const media = sheet.media?.mediaText;
    return media && media !== "all" ? `@media ${media}{${css}}` : css;
  }
  function paintToDataUrl(source, width, height) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.min(MAX_SIDE_PX, width));
      canvas.height = Math.max(1, Math.min(MAX_SIDE_PX, height));
      canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/png");
    } catch {
      return null;
    }
  }
  async function cloneDocument(inliner) {
    const inert = document.implementation.createHTMLDocument("");
    const root = document.documentElement;
    const clone = inert.importNode(root, true);
    const originals = [root, ...Array.from(root.querySelectorAll("*"))];
    const copies = [clone, ...Array.from(clone.querySelectorAll("*"))];
    const jobs = [];
    const after = [];
    const scroller = document.scrollingElement ?? root;
    originals.forEach((original, i) => {
      const copy = copies[i];
      const tag = original.localName;
      if (DROP_TAGS.has(tag)) {
        after.push(() => copy.remove());
        return;
      }
      for (const attr of Array.from(copy.attributes)) {
        if (!attr.namespaceURI && (attr.name === "xmlns" || !/^[A-Za-z_][\w.-]*$/.test(attr.name))) {
          copy.removeAttributeNode(attr);
        }
      }
      const style = window.getComputedStyle(original);
      const rect = original.getBoundingClientRect();
      const size = { width: `${rect.width}px`, height: `${rect.height}px` };
      if (style.position === "fixed" && style.display !== "none") {
        let anchor = original.parentElement;
        while (anchor && anchor !== root && window.getComputedStyle(anchor).position === "static") anchor = anchor.parentElement;
        const origin = anchor && anchor !== root ? anchor.getBoundingClientRect() : { left: -window.scrollX, top: -window.scrollY };
        setStyles(copy, {
          position: "absolute",
          left: `${rect.left - origin.left}px`,
          top: `${rect.top - origin.top}px`,
          right: "auto",
          bottom: "auto",
          margin: "0",
          "box-sizing": "border-box",
          ...size
        });
      }
      if (original !== root && original !== scroller && (original.scrollTop || original.scrollLeft)) {
        for (const child of Array.from(copy.children)) {
          setStyles(child, { translate: `${-original.scrollLeft}px ${-original.scrollTop}px` });
        }
      }
      if (original instanceof HTMLAnchorElement && original.hasAttribute("href")) {
        setStyles(copy, {
          color: style.color,
          "text-decoration-line": style.textDecorationLine,
          "text-decoration-style": style.textDecorationStyle,
          "text-decoration-color": style.textDecorationColor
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
          })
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
            ...size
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
            })
          );
        }
      }
      const inline = copy.getAttribute("style");
      if (inline && /url\(|vh\b/.test(inline)) {
        jobs.push(
          inliner.css(fixViewportUnits(copy.style.cssText), document.baseURI).then((css) => {
            copy.style.cssText = css;
          })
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
    for (let i = after.length - 1; i >= 0; i--) after[i]();
    const comments = inert.createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
    const stale = [];
    while (comments.nextNode()) stale.push(comments.currentNode);
    for (const node of stale) node.parentNode?.removeChild(node);
    return clone;
  }
  function asImage(doc, from, src, size) {
    const img = doc.createElement("img");
    for (const attr of Array.from(from.attributes)) {
      if (attr.name === "id" || attr.name === "class") img.setAttribute(attr.name, attr.value);
    }
    img.style.cssText = from.style.cssText;
    setStyles(img, size);
    img.setAttribute("src", src);
    return img;
  }
  function canvasColor() {
    for (const el of [document.documentElement, document.body]) {
      const color = el ? window.getComputedStyle(el).backgroundColor : "";
      if (color && color !== "transparent" && color !== "rgba(0, 0, 0, 0)") return color;
    }
    return "#ffffff";
  }
  async function buildSvg(inliner, width, height) {
    const clone = await cloneDocument(inliner);
    const sheets = [...Array.from(document.styleSheets), ...document.adoptedStyleSheets ?? []];
    let css = "";
    for (const sheet of sheets) css += await sheetCss(sheet, inliner, 0);
    const doc = clone.ownerDocument;
    const style = doc.createElement("style");
    style.textContent = css + FREEZE_CSS;
    (clone.querySelector("head") ?? clone).appendChild(style);
    const htmlStyle = window.getComputedStyle(document.documentElement);
    setStyles(clone, { width: `${document.documentElement.clientWidth}px`, height: htmlStyle.height });
    if (htmlStyle.display === "block") setStyles(clone, { display: "flow-root" });
    const body = clone.querySelector("body");
    if (body && document.body) setStyles(body, { height: window.getComputedStyle(document.body).height });
    const serializer = new XMLSerializer();
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    setStyles(svg, { "font-size": htmlStyle.fontSize, "font-family": htmlStyle.fontFamily, color: htmlStyle.color });
    const foreign = doc.createElementNS("http://www.w3.org/2000/svg", "foreignObject");
    foreign.setAttribute("width", "100%");
    foreign.setAttribute("height", "100%");
    foreign.appendChild(clone);
    svg.appendChild(foreign);
    return serializer.serializeToString(svg).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
  }
  function loadSvg(svg) {
    return new Promise((resolve, reject) => {
      let cspBlocked = false;
      const onViolation = (e) => {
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
        window.setTimeout(() => {
          done();
          reject(
            new Error(
              cspBlocked ? "screenshot failed: the page's CSP blocks data: images" : "screenshot failed: the browser could not render the page as an image"
            )
          );
        }, 50);
      };
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    });
  }
  async function render(el, full) {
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
    let svg;
    try {
      svg = await buildSvg(inliner, width, height);
    } finally {
      inliner.dispose();
    }
    const img = await loadSvg(svg);
    await new Promise((resolve) => window.setTimeout(resolve, 150));
    const cropW = Math.max(1, crop.width);
    const cropH = Math.max(1, crop.height);
    let scale = Math.min(
      window.devicePixelRatio || 1,
      2,
      MAX_SIDE_PX / cropW,
      MAX_SIDE_PX / cropH,
      Math.sqrt(MAX_AREA_PX / (cropW * cropH))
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
      if (base64.length / 4 * 3 <= MAX_PNG_BYTES) return base64;
      scale *= 0.7;
    }
    throw new Error("screenshot failed: could not produce a PNG under 5 MiB");
  }
  function captureElementPng(el, full) {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("screenshot failed: timed out after 8 s")), JOB_TIMEOUT_MS);
      render(el, full).then(resolve, reject).finally(() => window.clearTimeout(timer));
    });
  }

  // src/components/browser/injected/commands.ts
  var MAX_SNAPSHOT_LINES = 800;
  var MAX_WAIT_MS = 3e5;
  var DEFAULT_WAIT_MS = 5e3;
  var SNAPSHOT_SKIP_TAGS = /* @__PURE__ */ new Set([
    "script",
    "style",
    "template",
    "noscript",
    "head",
    "meta",
    "link",
    "title",
    "base"
  ]);
  var refEls = /* @__PURE__ */ new Map();
  var refCounter = 0;
  function resetRefs() {
    refEls.clear();
    refCounter = 0;
  }
  function assignRef(el) {
    refCounter += 1;
    const id = `e${refCounter}`;
    refEls.set(id, el);
    return id;
  }
  function resolveRef(refId) {
    const el = refEls.get(refId);
    if (!el || !el.isConnected) {
      throw new Error(`Unknown ref ${refId} \u2014 run snapshot again`);
    }
    return el;
  }
  function collapseText(s) {
    return s.replace(/\s+/g, " ").trim();
  }
  function directTextOf(el) {
    let out = "";
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) out += node.textContent ?? "";
    }
    return collapseText(out);
  }
  function styleHidden(el) {
    const style = window.getComputedStyle?.(el);
    if (style && (style.display === "none" || style.visibility === "hidden")) return true;
    return false;
  }
  function snapshotSkipped(el) {
    if (SNAPSHOT_SKIP_TAGS.has(el.tagName.toLowerCase())) return true;
    if (el.hasAttribute("hidden")) return true;
    if (el.hasAttribute("data-comment-ignore")) return true;
    return styleHidden(el);
  }
  var SNAPSHOT_INTERACTIVE_TAGS = /* @__PURE__ */ new Set([
    "a",
    "button",
    "input",
    "select",
    "textarea",
    "option",
    "label",
    "summary",
    "details",
    "audio",
    "video",
    "iframe",
    "canvas",
    "img"
  ]);
  function isInteractiveElement(el, tag) {
    if (SNAPSHOT_INTERACTIVE_TAGS.has(tag)) return true;
    if (el.hasAttribute("role") || el.hasAttribute("onclick") || el.hasAttribute("tabindex")) return true;
    if (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false") return true;
    const role = el.getAttribute("role");
    return !!role;
  }
  function snapshotAttrs(el, tag) {
    const attrs = [];
    const push = (name, value, max = 160) => {
      if (!value) return;
      attrs.push(`${name}="${collapseText(value).slice(0, max).replace(/"/g, '\\"')}"`);
    };
    push("id", el.getAttribute("id"), 80);
    push("role", el.getAttribute("role"), 60);
    push("href", el.getAttribute("href"), 200);
    push("type", el.getAttribute("type"), 40);
    push("name", el.getAttribute("name"), 80);
    push("placeholder", el.getAttribute("placeholder"), 120);
    push("aria-label", el.getAttribute("aria-label"), 120);
    push("alt", el.getAttribute("alt"), 120);
    push("title", el.getAttribute("title"), 120);
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const value = el.value;
      if (typeof value === "string" && value) push("value", isPassword(el) ? HIDDEN_VALUE : value, 160);
    }
    if (el.hasAttribute("disabled")) attrs.push("disabled");
    if (el.checked === true) attrs.push("checked");
    if (el.getAttribute("aria-expanded")) push("aria-expanded", el.getAttribute("aria-expanded"), 10);
    return attrs.length ? ` ${attrs.join(" ")}` : "";
  }
  function buildSnapshot(selector) {
    resetRefs();
    const root = selector ? document.querySelector(selector) : document.body;
    if (!root) {
      throw new Error(selector ? `No element matches selector: ${selector}` : "Document body is unavailable");
    }
    const lines = [];
    const walk = (el, depth) => {
      if (lines.length >= MAX_SNAPSHOT_LINES) return;
      if (snapshotSkipped(el)) return;
      const tag = el.tagName.toLowerCase();
      const ownText = directTextOf(el);
      const interactive = isInteractiveElement(el, tag);
      const heading = /^h[1-6]$/.test(tag);
      const media = tag === "img" || tag === "input" || tag === "textarea" || tag === "select" || tag === "canvas";
      const hasAttr = !!el.getAttribute("id") || !!el.getAttribute("name") || !!el.getAttribute("aria-label") || !!el.getAttribute("data-testid") || !!el.getAttribute("href") || !!el.getAttribute("placeholder");
      const emit = interactive || !!ownText || heading || media || hasAttr;
      let nextDepth = depth;
      if (emit) {
        const ref = assignRef(el);
        const text = ownText ? `${ownText}` : "";
        const open = `${"  ".repeat(depth)}[${ref}] <${tag}${snapshotAttrs(el, tag)}`;
        const line = tag === "img" || tag === "input" ? `${open} />` : `${open}>${text ? ` ${text}` : ""}</${tag}>`;
        lines.push(line);
        nextDepth = depth + 1;
      }
      for (const child of Array.from(el.children)) {
        if (lines.length >= MAX_SNAPSHOT_LINES) break;
        walk(child, nextDepth);
      }
    };
    walk(root, 0);
    return lines.join("\n");
  }
  function safeScrollIntoView(el) {
    try {
      el.scrollIntoView?.({ block: "center", inline: "center" });
    } catch {
    }
  }
  function dispatchMouseEvent(el, type) {
    try {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0 }));
    } catch {
    }
  }
  function clickRef(refId) {
    const el = resolveRef(refId);
    safeScrollIntoView(el);
    dispatchMouseEvent(el, "pointerdown");
    dispatchMouseEvent(el, "mousedown");
    dispatchMouseEvent(el, "mouseup");
    if (typeof el.click === "function") {
      el.click();
    } else {
      dispatchMouseEvent(el, "click");
    }
    return { url: appUrl() };
  }
  function fillRef(refId, text) {
    const el = resolveRef(refId);
    safeScrollIntoView(el);
    let value = text;
    if (el instanceof HTMLInputElement) {
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      value = el.value;
    } else if (el instanceof HTMLTextAreaElement) {
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      value = el.value;
    } else if (el instanceof HTMLSelectElement) {
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      value = el.value;
    } else if (el instanceof HTMLElement && (el.isContentEditable || el.getAttribute("contenteditable") !== null)) {
      el.focus();
      el.textContent = text;
      value = el.textContent ?? "";
    } else {
      throw new Error(`Ref ${refId} is not fillable`);
    }
    try {
      el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
      el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    } catch {
    }
    return { value: isPassword(el) && value ? HIDDEN_VALUE : value, url: appUrl() };
  }
  var MODIFIERS = {
    control: "ctrlKey",
    ctrl: "ctrlKey",
    shift: "shiftKey",
    alt: "altKey",
    meta: "metaKey",
    cmd: "metaKey"
  };
  function parseChord(input) {
    const chord = { key: input, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    let rest = input;
    for (let plus = rest.indexOf("+"); plus > 0 && plus < rest.length - 1; plus = rest.indexOf("+")) {
      const flag = MODIFIERS[rest.slice(0, plus).toLowerCase()];
      if (!flag) break;
      chord[flag] = true;
      rest = rest.slice(plus + 1);
    }
    chord.key = rest;
    if (rest.length === 1 && chord.shiftKey) chord.key = rest.toUpperCase();
    else if (rest.length === 1 && (chord.ctrlKey || chord.metaKey)) chord.key = rest.toLowerCase();
    return chord;
  }
  function pressKey(input) {
    if (!input) throw new Error("key is required");
    const chord = parseChord(input);
    const { key } = chord;
    const active = document.activeElement;
    const target = active && active !== document.body ? active : document.body ?? document.documentElement;
    const code = key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key === " " ? "Space" : key;
    const init2 = { ...chord, code, bubbles: true, cancelable: true };
    const command = chord.ctrlKey || chord.metaKey;
    let keydown;
    try {
      keydown = new KeyboardEvent("keydown", init2);
      target.dispatchEvent(keydown);
      if (!command) target.dispatchEvent(new KeyboardEvent("keypress", init2));
      target.dispatchEvent(new KeyboardEvent("keyup", init2));
    } catch {
      return { url: appUrl() };
    }
    if (key === "Enter" && !command && !keydown.defaultPrevented) {
      const el = active instanceof HTMLElement ? active : null;
      if (el) {
        const form = el.closest("form");
        if (form) form.requestSubmit?.();
        else el.click?.();
      }
    }
    return { url: appUrl() };
  }
  function scrollPage(refId, dy) {
    const distance = typeof dy === "number" && Number.isFinite(dy) ? dy : void 0;
    if (refId) {
      const el = resolveRef(refId);
      if (distance === void 0) {
        safeScrollIntoView(el);
      } else if (typeof el.scrollBy === "function") {
        el.scrollBy({ top: distance, left: 0, behavior: "instant" });
      } else {
        el.scrollTop += distance;
      }
      return { value: String(el.scrollTop ?? 0), url: appUrl() };
    }
    window.scrollBy({ top: distance ?? 400, left: 0, behavior: "instant" });
    return { value: String(window.scrollY ?? 0), url: appUrl() };
  }
  function waitFor(cmd) {
    const text = typeof cmd.text === "string" ? cmd.text : void 0;
    const selector = typeof cmd.selector === "string" ? cmd.selector : void 0;
    const url = typeof cmd.url === "string" ? cmd.url : void 0;
    const rawTimeout = typeof cmd.timeoutMs === "number" && Number.isFinite(cmd.timeoutMs) ? cmd.timeoutMs : DEFAULT_WAIT_MS;
    const timeoutMs = Math.max(50, Math.min(MAX_WAIT_MS, rawTimeout));
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const check = () => {
        try {
          if (selector && !document.querySelector(selector)) return false;
          if (text) {
            const bodyText = document.body?.innerText ?? document.body?.textContent ?? "";
            if (!bodyText.includes(text)) return false;
          }
          if (url && !location.href.includes(url) && !appUrl().includes(url)) return false;
        } catch {
          return false;
        }
        return true;
      };
      const poll = () => {
        if (check()) {
          resolve({ url: appUrl(), value: "ok" });
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error("wait timed out"));
          return;
        }
        window.setTimeout(poll, 50);
      };
      poll();
    });
  }
  function evalInPage(js) {
    if (!js) throw new Error("js is required");
    let result;
    try {
      let fn;
      try {
        fn = new Function(`return (${js});`);
      } catch (first) {
        if (!(first instanceof SyntaxError)) throw first;
        fn = new Function(js);
      }
      result = fn.call(window);
    } catch (err) {
      if (err instanceof EvalError) throw new Error("The page's CSP blocks eval");
      throw err;
    }
    if (result === void 0) return "undefined";
    if (typeof result === "string") return result;
    try {
      const json = JSON.stringify(result);
      if (typeof json === "string") return json;
    } catch {
    }
    return String(result);
  }
  function normalizeCommand(raw, args) {
    let obj;
    if (typeof raw === "string") obj = { ...args ?? {}, type: raw };
    else if (raw && typeof raw === "object" && !Array.isArray(raw)) obj = raw;
    else throw new Error("invalid browser command");
    if (typeof obj.type !== "string" || !obj.type) throw new Error("invalid browser command");
    return obj;
  }
  async function executeCommand(raw, args) {
    const cmd = normalizeCommand(raw, args);
    const str = (v) => typeof v === "string" ? v : void 0;
    const num2 = (v) => typeof v === "number" && Number.isFinite(v) ? v : void 0;
    switch (cmd.type) {
      case "reload":
        location.reload();
        return { url: appUrl() };
      case "back":
        history.back();
        return {};
      case "forward":
        history.forward();
        return {};
      case "url":
        return { url: appUrl() };
      case "snapshot": {
        const snapshot = buildSnapshot(str(cmd.selector));
        return { snapshot, url: appUrl() };
      }
      case "screenshot": {
        const refId = str(cmd.refId);
        const el = refId ? resolveRef(refId) : null;
        const pngBase64 = await captureElementPng(el, cmd.full === true);
        return { url: appUrl(), pngBase64 };
      }
      case "console":
        return { logs: readConsole(str(cmd.level), num2(cmd.since)), url: appUrl() };
      case "click":
        return clickRef(str(cmd.refId) ?? "");
      case "fill": {
        const refId = str(cmd.refId);
        if (!refId) throw new Error("refId is required");
        return fillRef(refId, str(cmd.text) ?? "");
      }
      case "press":
        return pressKey(str(cmd.key) ?? "");
      case "scroll":
        return scrollPage(str(cmd.refId), num2(cmd.dy));
      case "wait":
        return waitFor(cmd);
      case "eval": {
        const js = str(cmd.js);
        if (js == null) throw new Error("js is required");
        return { value: evalInPage(js), url: appUrl() };
      }
      default:
        throw new Error(`unsupported browser command: ${cmd.type}`);
    }
  }

  // src/components/browser/injected/pageProtocol.ts
  var MAX_LOCATE_ITEMS = 200;

  // src/components/comments/data/limits.ts
  var MAX_QUOTE_BYTES = 2048;
  var encoder = new TextEncoder();
  function utf8Bytes(s) {
    return encoder.encode(s).length;
  }
  function truncateUtf8(s, max) {
    if (utf8Bytes(s) <= max) return s;
    let out = "";
    let used = 0;
    for (const ch of s) {
      const n = utf8Bytes(ch);
      if (used + n > max) break;
      out += ch;
      used += n;
    }
    return out;
  }

  // src/components/comments/text/surfaceText.ts
  var COMMENT_IGNORE_ATTR = "data-comment-ignore";
  function surfaceTextNodes(root) {
    const doc = root.ownerDocument;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return n.hasAttribute(COMMENT_IGNORE_ATTR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
    });
    const out = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n);
    return out;
  }
  function surfaceText(el) {
    let s = "";
    for (const t of surfaceTextNodes(el)) s += t.data;
    return s;
  }

  // src/components/comments/text/anchorGeometry.ts
  var CONTEXT_CHARS = 160;
  function occurrenceAt(corpus, quote, at) {
    if (!quote) return 0;
    let n = 0;
    for (let i = corpus.indexOf(quote); i !== -1 && i < at; i = corpus.indexOf(quote, i + quote.length)) n += 1;
    return n;
  }
  function wholeCodePoints(s, side) {
    return side === "prefix" ? s.replace(/^[\uDC00-\uDFFF]/, "") : s.replace(/[\uD800-\uDBFF]$/, "");
  }
  function quoteContextFromText(corpus, start, end, selected) {
    const os = Math.max(0, Math.min(start, corpus.length));
    const oe = Math.max(os, Math.min(end, corpus.length));
    const raw = selected ?? corpus.slice(os, oe);
    const quote = wholeCodePoints(wholeCodePoints(truncateUtf8(raw, MAX_QUOTE_BYTES), "prefix"), "suffix");
    const matched = corpus.slice(os, os + quote.length) === quote;
    const qEnd = matched ? os + quote.length : oe;
    return {
      quote,
      prefix: wholeCodePoints(corpus.slice(Math.max(0, os - CONTEXT_CHARS), os), "prefix"),
      suffix: wholeCodePoints(corpus.slice(qEnd, qEnd + CONTEXT_CHARS), "suffix"),
      occurrence: matched ? occurrenceAt(corpus, quote, os) : 0
    };
  }

  // src/components/comments/text/locateQuote.ts
  function commonSuffix(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
    return n;
  }
  function commonPrefix(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
    return n;
  }
  function locateQuote(corpus, q) {
    if (!q.quote) return null;
    const hits = [];
    for (let i = corpus.indexOf(q.quote); i !== -1; i = corpus.indexOf(q.quote, i + q.quote.length)) hits.push(i);
    if (hits.length === 0) return null;
    if (hits.length === 1) return { start: hits[0], end: hits[0] + q.quote.length };
    const scored = hits.map((at, idx) => ({
      at,
      idx,
      score: commonSuffix(corpus.slice(Math.max(0, at - q.prefix.length), at), q.prefix) + commonPrefix(corpus.slice(at + q.quote.length, at + q.quote.length + q.suffix.length), q.suffix)
    }));
    const best = Math.max(...scored.map((x) => x.score));
    const top = scored.filter((x) => x.score === best);
    const pick = top.find((x) => x.idx === q.occurrence) ?? top[0];
    return { start: pick.at, end: pick.at + q.quote.length };
  }

  // src/components/browser/injected/selection.ts
  var SKIP_TAGS = /* @__PURE__ */ new Set(["script", "style", "template", "noscript"]);
  var BLOCK_SELECTOR = "address,article,aside,blockquote,caption,dd,details,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,summary,table,tbody,td,tfoot,th,thead,tr,ul";
  var EDITABLE_SELECTOR = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
  var SELECTION_SETTLE_MS = 300;
  var RECT_THROTTLE_MS = 60;
  function compactString(s) {
    return s.replace(/\s+/g, "");
  }
  function isSkippedElement(el) {
    return SKIP_TAGS.has(el.tagName.toLowerCase()) || el.hasAttribute("data-comment-ignore");
  }
  function frameTextNodes(root) {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return isSkippedElement(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
    });
    const out = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n);
    return out;
  }
  function buildCorpus(root) {
    const nodes = [];
    let text = "";
    for (const node of frameTextNodes(root)) {
      const start = text.length;
      text += node.data;
      nodes.push({ node, start, end: text.length });
    }
    if (!root.querySelector("script, style, template, noscript")) text = surfaceText(root);
    const compactChars = [];
    const compactOrig = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (!/\s/.test(ch)) {
        compactChars.push(ch);
        compactOrig.push(i);
      }
    }
    return { text, nodes, compact: compactChars.join(""), compactOrig };
  }
  function offsetIn(corpus, root, node, offset) {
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
  function compactPosOfOrig(corpus, origPos) {
    let lo = 0;
    let hi = corpus.compactOrig.length;
    while (lo < hi) {
      const mid = lo + hi >> 1;
      if (corpus.compactOrig[mid] < origPos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function occurrenceAtCompact(compact, quote, at) {
    if (!quote) return 0;
    let n = 0;
    for (let i = compact.indexOf(quote); i !== -1 && i < at; i = compact.indexOf(quote, i + quote.length)) n += 1;
    return n;
  }
  function isEditableNode(node) {
    const el = node instanceof Element ? node : node?.parentElement ?? null;
    return !!el?.closest(EDITABLE_SELECTOR);
  }
  function selectionRect(range) {
    const rects = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()).filter((r2) => r2.width > 0 && r2.height > 0) : [];
    let r = rects[0] ?? null;
    if (!r && typeof range.getBoundingClientRect === "function") r = range.getBoundingClientRect();
    if (!r) {
      const el = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
      const fallback = el?.getBoundingClientRect?.();
      if (fallback) r = fallback;
    }
    return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : { x: 0, y: 0, width: 0, height: 0 };
  }
  function readableText(corpus, start, end) {
    let out = "";
    let prevBlock = null;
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
  function computeSelection() {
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
      visible: isRectVisible(range.startContainer.parentElement, rect)
    };
  }
  function quoteRect(ref) {
    if (!document.body) return null;
    const corpus = buildCorpus(document.body);
    const before = compactString(ref.prefix);
    const hit2 = locateQuote(corpus.compact, {
      quote: compactString(ref.quote),
      prefix: before,
      suffix: compactString(ref.suffix),
      occurrence: ref.occurrence
    });
    if (!hit2) return null;
    const at = (orig) => corpus.nodes.find((n) => orig >= n.start && orig < n.end);
    const start = corpus.compactOrig[hit2.start];
    const end = corpus.compactOrig[hit2.end - 1];
    const from = at(start);
    const to = at(end);
    if (!from || !to) return null;
    const range = document.createRange();
    range.setStart(from.node, start - from.start);
    range.setEnd(to.node, end - to.start + 1);
    return selectionRect(range);
  }
  var lastSentSelection = false;
  var settleTimer = null;
  var lastRectSentAt = 0;
  function sendSelectionOrClear() {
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
        visible: false
      });
    }
  }
  function onSelectionChange() {
    if (settleTimer != null) window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = null;
      sendSelectionOrClear();
    }, SELECTION_SETTLE_MS);
  }
  var rectRaf = null;
  var rectTrailing = null;
  function scheduleRectUpdate() {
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

  // src/components/browser/injected/page.ts
  var CHANGED_THROTTLE_MS = 100;
  var MAX_NAME = 80;
  var MAX_SNIPPET = 300;
  var ROLE_BY_TAG = {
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
    iframe: "Frame"
  };
  var clip = (s, max) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  function roleOf(el) {
    return clip(el.getAttribute("role"), 40) || ROLE_BY_TAG[el.localName] || "Section";
  }
  function nameOf(el) {
    if (el === document.body) return "Page";
    const attr = (n) => clip(el.getAttribute(n), MAX_NAME);
    const labelled = el.labels?.[0]?.textContent;
    const own = el.children.length > 3 || isPassword(el) ? "" : clip(el.textContent, MAX_NAME);
    return attr("aria-label") || attr("alt") || clip(labelled, MAX_NAME) || attr("title") || attr("placeholder") || own || roleOf(el);
  }
  function selectorOf(el) {
    const parts = [];
    for (let cur = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      if (cur.id && document.querySelectorAll(`#${CSS.escape(cur.id)}`).length === 1) {
        return [`#${CSS.escape(cur.id)}`, ...parts].join(" > ");
      }
      let nth = 1;
      for (let s = cur.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === cur.localName) nth += 1;
      parts.unshift(`${CSS.escape(cur.localName)}:nth-of-type(${nth})`);
    }
    return ["body", ...parts].join(" > ");
  }
  function snippetOf(el) {
    const attrs = Array.from(el.attributes).filter((a) => a.name !== "value").map((a) => ` ${a.name}="${a.value.slice(0, 80)}"`).join("");
    return `<${el.localName}${attrs}>`.slice(0, MAX_SNIPPET);
  }
  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  function describe(el) {
    const element = {
      name: nameOf(el),
      role: roleOf(el),
      selector: selectorOf(el),
      ...el.id ? { id: el.id.slice(0, 128) } : {},
      snippet: snippetOf(el)
    };
    return { rect: rectOf(el), element };
  }
  function holds(el, box) {
    const r = el.getBoundingClientRect();
    return r.left <= box.x && r.top <= box.y && r.right >= box.x + box.width && r.bottom >= box.y + box.height;
  }
  function hit(x, y, width, height) {
    const box = width || height;
    let el = document.elementFromPoint(x + width / 2, y + height / 2);
    while (box && el && el !== document.body && !holds(el, { x, y, width, height })) el = el.parentElement;
    if (!el || !box && (el === document.body || el === document.documentElement)) return null;
    return describe(el === document.documentElement ? document.body : el);
  }
  var shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && window.getComputedStyle(el).visibility !== "hidden";
  };
  function query(selector) {
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  }
  function step(selector, dir) {
    const from = selector ? query(selector) : null;
    let next;
    if (!from || from === document.body) {
      const top = Array.from(document.body.children).filter(shown);
      next = dir === "parent" ? void 0 : dir === "prev" ? top[top.length - 1] : top[0];
    } else if (dir === "parent") {
      next = from.parentElement === document.body ? void 0 : from.parentElement ?? void 0;
    } else if (dir === "child") {
      next = Array.from(from.children).find(shown);
    } else {
      const along = dir === "next" ? "nextElementSibling" : "previousElementSibling";
      let s = from[along];
      while (s && !shown(s)) s = s[along];
      next = s ?? void 0;
    }
    return next ? describe(next) : null;
  }
  function locate(item) {
    if ("quote" in item) return quoteRect(item);
    const el = query(item.selector);
    return el && shown(el) ? rectOf(el) : null;
  }
  function scrollAt(dx, dy, x, y) {
    for (let el = document.elementFromPoint(x, y); el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      const style = window.getComputedStyle(el);
      const canY = dy !== 0 && el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(style.overflowY);
      const canX = dx !== 0 && el.scrollWidth > el.clientWidth && /(auto|scroll)/.test(style.overflowX);
      if (canY || canX) {
        el.scrollBy({ left: dx, top: dy, behavior: "instant" });
        return;
      }
    }
    window.scrollBy({ left: dx, top: dy, behavior: "instant" });
  }
  function reveal(target, part) {
    if ("quote" in target) {
      const r = quoteRect(target);
      if (r) window.scrollBy({ top: r.y - window.innerHeight / 3, behavior: "instant" });
      return;
    }
    const el = query(target.selector);
    if (!el) return;
    const block = el.getBoundingClientRect().height > window.innerHeight ? "start" : "center";
    el.scrollIntoView?.({ block, inline: "nearest" });
    if (!part) return;
    const middle = el.getBoundingClientRect().top + num(part.y) + num(part.height) / 2;
    window.scrollBy({ top: middle - window.innerHeight / 2, behavior: "instant" });
  }
  var watching = false;
  var changedTimer = null;
  function changed() {
    if (changedTimer != null) return;
    changedTimer = window.setTimeout(() => {
      changedTimer = null;
      post({ type: "vst:changed" });
    }, CHANGED_THROTTLE_MS);
  }
  function watch() {
    if (watching) return;
    watching = true;
    window.addEventListener("scroll", changed, { passive: true, capture: true });
    window.addEventListener("resize", changed);
    new MutationObserver(changed).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  var num = (v) => typeof v === "number" && Number.isFinite(v) ? v : 0;
  async function handlePageRequest(m) {
    watch();
    switch (m.op) {
      case "hit":
        return { hit: hit(num(m.x), num(m.y), num(m.width), num(m.height)) };
      case "step":
        return { hit: step(typeof m.selector === "string" ? m.selector : null, m.dir) };
      case "locate":
        return { rects: (Array.isArray(m.items) ? m.items.slice(0, MAX_LOCATE_ITEMS) : []).map(locate) };
      case "crop":
        return { png: await captureElementPng(null, false) };
      case "scrollBy":
        scrollAt(num(m.dx), num(m.dy), num(m.x), num(m.y));
        return {};
      case "reveal":
        if (m.target) reveal(m.target, m.part);
        return {};
      default:
        throw new Error("unsupported page request");
    }
  }
  function onCommentKey(event) {
    if (!event.shiftKey || event.altKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "c") return;
    event.preventDefault();
    post({ type: "vst:comment-key" });
  }

  // src/components/browser/injected/bridge.ts
  var queued = [];
  function handleHostMessageValue(raw) {
    let msg = raw;
    if (typeof raw === "string") {
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    const m = msg;
    if (typeof m.docId !== "string" || m.docId !== DOC_ID) return;
    if (m.type === "vst:ping") post({ type: "vst:alive" });
    else if (queued) queued.push(m);
    else dispatch(m);
  }
  function dispatch(m) {
    if (m.type === "vst:page") {
      const requestId = typeof m.requestId === "string" ? m.requestId : "";
      if (!requestId) return;
      void handlePageRequest(m).then(
        (data) => post({ type: "vst:page-result", requestId, ok: true, data }),
        () => post({ type: "vst:page-result", requestId, ok: false })
      );
    } else if (m.type === "vst:history") {
      if (m.dir === "back") history.back();
      else if (m.dir === "forward") history.forward();
    } else if (m.type === "vst:cmd") {
      const requestId = typeof m.requestId === "string" ? m.requestId : "";
      if (!requestId) return;
      const args = m.args && typeof m.args === "object" && !Array.isArray(m.args) ? m.args : void 0;
      void executeCommand(m.command, args).then((data) => post({ type: "vst:cmd-result", requestId, ok: true, data })).catch(
        (err) => post({ type: "vst:cmd-result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) })
      );
    }
  }
  var SCROLL_KEY = "vst:scroll";
  var scrollSaveTimer = null;
  function saveScrollNow() {
    try {
      const saved = { path: window.location.pathname, y: Math.round(window.scrollY) };
      window.sessionStorage.setItem(SCROLL_KEY, JSON.stringify(saved));
    } catch {
    }
  }
  function scheduleScrollSave() {
    if (scrollSaveTimer != null) return;
    scrollSaveTimer = window.setTimeout(() => {
      scrollSaveTimer = null;
      saveScrollNow();
    }, 100);
  }
  function restoreScroll(kind) {
    try {
      const raw = window.sessionStorage.getItem(SCROLL_KEY);
      if (raw == null) return;
      window.sessionStorage.removeItem(SCROLL_KEY);
      const saved = JSON.parse(raw);
      const parentLoad = kind !== "pop" && !document.referrer.startsWith(`${window.location.origin}/`);
      if (saved.path !== window.location.pathname || !(kind === "reload" || parentLoad)) return;
      const y = typeof saved.y === "number" ? saved.y : 0;
      if (y > 0) window.requestAnimationFrame(() => window.scrollTo(0, y));
    } catch {
    }
  }
  function bootKind() {
    const activation = window.navigation?.activation?.navigationType;
    if (activation === "push" || activation === "replace" || activation === "reload") return activation;
    if (activation === "traverse") return "pop";
    const entry = window.performance?.getEntriesByType?.("navigation")[0];
    if (entry?.type === "reload") return "reload";
    return entry?.type === "back_forward" ? "pop" : "push";
  }
  var postFocus = () => post({ type: "vst:focus" });
  var initialKind = bootKind();
  function boot() {
    installConsoleHooks();
    installNav();
    installPopups();
    window.addEventListener("focus", postFocus);
    window.addEventListener("pointerdown", postFocus, true);
    window.addEventListener("keydown", onCommentKey, true);
    window.addEventListener("message", (event) => {
      if (acceptMessage(event)) handleHostMessageValue(event.data);
    });
    window.__vstReceive = handleHostMessageValue;
    post({ type: "vst:boot", pathname: window.location.pathname, path: pagePath(), kind: initialKind });
  }
  function init() {
    if (!document.body) return;
    restoreScroll(initialKind);
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("click", onLinkClick);
    window.addEventListener("scroll", scheduleRectUpdate, { passive: true, capture: true });
    window.addEventListener("resize", scheduleRectUpdate);
    window.addEventListener("scroll", scheduleScrollSave, { passive: true });
    window.addEventListener("pagehide", saveScrollNow);
    window.addEventListener("beforeunload", saveScrollNow);
    post({ type: "vst:ready", pathname: window.location.pathname, path: pagePath() });
    const early = queued ?? [];
    queued = null;
    early.forEach(dispatch);
  }
  var marked = window;
  if (!marked.__VST_BRIDGE__) {
    marked.__VST_BRIDGE__ = { version: 5, docId: DOC_ID };
    if (DOC_ID) {
      boot();
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
      else init();
    }
  }
})();
