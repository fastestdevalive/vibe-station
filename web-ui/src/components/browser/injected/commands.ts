/** `vst browser …` commands that run inside the page. */
import { readConsole, type ConsoleEntry } from "./console";
import { HIDDEN_VALUE, isPassword } from "./dom";
import { appUrl } from "./nav";
import { captureElementPng } from "./screenshot";

export interface CommandData {
  url?: string;
  snapshot?: string;
  logs?: ConsoleEntry[];
  value?: string;
  /** Internal (stripped by the host before `/command-result`): PNG bytes for the host to upload. */
  pngBase64?: string;
}

interface Command {
  type: string;
  [key: string]: unknown;
}

const MAX_SNAPSHOT_LINES = 800;
const MAX_WAIT_MS = 300_000;
const DEFAULT_WAIT_MS = 5000;
const SNAPSHOT_SKIP_TAGS = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "head",
  "meta",
  "link",
  "title",
  "base",
]);

const refEls = new Map<string, Element>();
let refCounter = 0;

function resetRefs(): void {
  refEls.clear();
  refCounter = 0;
}

function assignRef(el: Element): string {
  refCounter += 1;
  const id = `e${refCounter}`;
  refEls.set(id, el);
  return id;
}

export function resolveRef(refId: string): Element {
  const el = refEls.get(refId);
  if (!el || !el.isConnected) {
    throw new Error(`Unknown ref ${refId} — run snapshot again`);
  }
  return el;
}

function collapseText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function directTextOf(el: Element): string {
  let out = "";
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) out += node.textContent ?? "";
  }
  return collapseText(out);
}

function styleHidden(el: Element): boolean {
  const style = window.getComputedStyle?.(el);
  if (style && (style.display === "none" || style.visibility === "hidden")) return true;
  return false;
}

function snapshotSkipped(el: Element): boolean {
  if (SNAPSHOT_SKIP_TAGS.has(el.tagName.toLowerCase())) return true;
  if (el.hasAttribute("hidden")) return true;
  if (el.hasAttribute("data-comment-ignore")) return true;
  return styleHidden(el);
}

const SNAPSHOT_INTERACTIVE_TAGS = new Set([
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
  "img",
]);

function isInteractiveElement(el: Element, tag: string): boolean {
  if (SNAPSHOT_INTERACTIVE_TAGS.has(tag)) return true;
  if (el.hasAttribute("role") || el.hasAttribute("onclick") || el.hasAttribute("tabindex")) return true;
  if (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false") return true;
  const role = el.getAttribute("role");
  return !!role;
}

function snapshotAttrs(el: Element, tag: string): string {
  const attrs: string[] = [];
  const push = (name: string, value: string | null, max = 160) => {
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
    const value = (el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value;
    if (typeof value === "string" && value) push("value", isPassword(el) ? HIDDEN_VALUE : value, 160);
  }
  if (el.hasAttribute("disabled")) attrs.push("disabled");
  if ((el as HTMLInputElement).checked === true) attrs.push("checked");
  if (el.getAttribute("aria-expanded")) push("aria-expanded", el.getAttribute("aria-expanded"), 10);
  return attrs.length ? ` ${attrs.join(" ")}` : "";
}

function buildSnapshot(selector?: string): string {
  resetRefs();
  const root: Element | null = selector ? document.querySelector(selector) : document.body;
  if (!root) {
    throw new Error(selector ? `No element matches selector: ${selector}` : "Document body is unavailable");
  }
  const lines: string[] = [];
  const walk = (el: Element, depth: number): void => {
    if (lines.length >= MAX_SNAPSHOT_LINES) return;
    if (snapshotSkipped(el)) return;
    const tag = el.tagName.toLowerCase();
    const ownText = directTextOf(el);
    const interactive = isInteractiveElement(el, tag);
    const heading = /^h[1-6]$/.test(tag);
    const media = tag === "img" || tag === "input" || tag === "textarea" || tag === "select" || tag === "canvas";
    const hasAttr =
      !!el.getAttribute("id") ||
      !!el.getAttribute("name") ||
      !!el.getAttribute("aria-label") ||
      !!el.getAttribute("data-testid") ||
      !!el.getAttribute("href") ||
      !!el.getAttribute("placeholder");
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

function safeScrollIntoView(el: Element): void {
  try {
    (el as HTMLElement).scrollIntoView?.({ block: "center", inline: "center" });
  } catch {
    /* ignore */
  }
}

function dispatchMouseEvent(el: Element, type: string): void {
  try {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0 }));
  } catch {
    /* ignore */
  }
}

function clickRef(refId: string): CommandData {
  const el = resolveRef(refId);
  safeScrollIntoView(el);
  dispatchMouseEvent(el, "pointerdown");
  dispatchMouseEvent(el, "mousedown");
  dispatchMouseEvent(el, "mouseup");
  if (typeof (el as HTMLElement).click === "function") {
    (el as HTMLElement).click();
  } else {
    dispatchMouseEvent(el, "click");
  }
  return { url: appUrl() };
}

function fillRef(refId: string, text: string): CommandData {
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
    /* ignore */
  }
  return { value: isPassword(el) && value ? HIDDEN_VALUE : value, url: appUrl() };
}

interface Chord {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

const MODIFIERS: Record<string, "ctrlKey" | "shiftKey" | "altKey" | "metaKey"> = {
  control: "ctrlKey",
  ctrl: "ctrlKey",
  shift: "shiftKey",
  alt: "altKey",
  meta: "metaKey",
  cmd: "metaKey",
};

/** `Control+Shift+K` → flags + key. A trailing `+` is the literal plus key. */
function parseChord(input: string): Chord {
  const chord: Chord = { key: input, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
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

export function pressKey(input: string): CommandData {
  if (!input) throw new Error("key is required");
  const chord = parseChord(input);
  const { key } = chord;
  const active = document.activeElement;
  const target: EventTarget = active && active !== document.body ? active : (document.body ?? document.documentElement);
  const code =
    key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key === " " ? "Space" : key;
  const init: KeyboardEventInit = { ...chord, code, bubbles: true, cancelable: true };
  const command = chord.ctrlKey || chord.metaKey;
  let keydown: KeyboardEvent;
  try {
    keydown = new KeyboardEvent("keydown", init);
    target.dispatchEvent(keydown);
    if (!command) target.dispatchEvent(new KeyboardEvent("keypress", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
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

export function scrollPage(refId: string | undefined, dy: number | undefined): CommandData {
  const distance = typeof dy === "number" && Number.isFinite(dy) ? dy : undefined;
  if (refId) {
    const el = resolveRef(refId) as HTMLElement;
    if (distance === undefined) {
      safeScrollIntoView(el);
    } else if (typeof el.scrollBy === "function") {
      el.scrollBy({ top: distance, left: 0, behavior: "instant" as ScrollBehavior });
    } else {
      el.scrollTop += distance;
    }
    return { value: String(el.scrollTop ?? 0), url: appUrl() };
  }
  window.scrollBy({ top: distance ?? 400, left: 0, behavior: "instant" as ScrollBehavior });
  return { value: String(window.scrollY ?? 0), url: appUrl() };
}

function waitFor(cmd: Command): Promise<CommandData> {
  const text = typeof cmd.text === "string" ? cmd.text : undefined;
  const selector = typeof cmd.selector === "string" ? cmd.selector : undefined;
  const url = typeof cmd.url === "string" ? cmd.url : undefined;
  const rawTimeout = typeof cmd.timeoutMs === "number" && Number.isFinite(cmd.timeoutMs) ? cmd.timeoutMs : DEFAULT_WAIT_MS;
  const timeoutMs = Math.max(50, Math.min(MAX_WAIT_MS, rawTimeout));
  const deadline = Date.now() + timeoutMs;
  return new Promise<CommandData>((resolve, reject) => {
    const check = (): boolean => {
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

function evalInPage(js: string): string {
  if (!js) throw new Error("js is required");
  let result: unknown;
  try {
    let fn: () => unknown;
    try {
      fn = new Function(`return (${js});`) as () => unknown;
    } catch (first) {
      if (!(first instanceof SyntaxError)) throw first;
      fn = new Function(js) as () => unknown;
    }
    result = fn.call(window);
  } catch (err) {
    if (err instanceof EvalError) throw new Error("The page's CSP blocks eval");
    throw err;
  }
  if (result === undefined) return "undefined";
  if (typeof result === "string") return result;
  try {
    const json = JSON.stringify(result);
    if (typeof json === "string") return json;
  } catch {
    /* circular */
  }
  return String(result);
}
function normalizeCommand(raw: unknown, args?: Record<string, unknown>): Command {
  let obj: Record<string, unknown>;
  if (typeof raw === "string") obj = { ...(args ?? {}), type: raw };
  else if (raw && typeof raw === "object" && !Array.isArray(raw)) obj = raw as Record<string, unknown>;
  else throw new Error("invalid browser command");
  if (typeof obj.type !== "string" || !obj.type) throw new Error("invalid browser command");
  return obj as Command;
}

export async function executeCommand(raw: unknown, args: Record<string, unknown> | undefined): Promise<CommandData> {
  const cmd = normalizeCommand(raw, args);
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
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
      return { logs: readConsole(str(cmd.level), num(cmd.since)), url: appUrl() };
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
      return scrollPage(str(cmd.refId), num(cmd.dy));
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
