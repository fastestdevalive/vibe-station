/** Reads where each agent is on screen, in Tabs or on the map, as boxes relative to the fly layer. */
import type { Box, SourceKind, StandInDest, StandInSource } from "./fly";

export interface TabSource extends StandInSource {
  id: string;
  fontSize: number;
  /** The icon or the name could not be measured: a guessed spot was used. */
  guessed?: boolean;
}

// `data-agent-icon` wraps an agent's icon; `data-agent-icon-first` marks a line that starts with it.
const ICON = "[data-agent-icon], [data-agent-icon-first] > :first-child";
const NAME = "[data-agent-name]";

function relative(r: DOMRect, origin: DOMRect): Box {
  return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
}

const centred = (b: Box): Box => ({ ...b, x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** The element's box, or null when it is not drawn inside `within`. */
function shownBox(el: Element, within: DOMRect, origin: DOMRect): Box | null {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  if (r.right <= within.left || r.left >= within.right || r.bottom <= within.top || r.top >= within.bottom) return null;
  return relative(r, origin);
}

/** The words themselves, clipped to their element: a row's name cell is far wider than the name in it. */
function words(el: Element, origin: DOMRect): { box: Box; full: number } | null {
  const r = el.getBoundingClientRect();
  if (r.width <= 0) return null;
  const range = document.createRange();
  range.selectNodeContents(el);
  const text = range.getBoundingClientRect?.();
  if (text && text.width > 4) {
    const x = Math.max(text.left, r.left);
    const w = Math.min(text.right, r.right) - x;
    if (w > 4) return { box: { x: x - origin.left, y: text.top - origin.top, w, h: text.height }, full: text.width };
  }
  return { box: relative(r, origin), full: r.width };
}

function iconAndName(el: Element, rect: Box, origin: DOMRect): Pick<TabSource, "icon" | "name" | "fontSize" | "full" | "guessed"> {
  // The glyph itself: its wrapper is wider, and the stand-in is sized by the glyph.
  const slot = el.querySelector(ICON);
  const icon = slot?.querySelector("svg, img") ?? slot;
  const name = el.querySelector(NAME);
  const iconBox = icon?.getBoundingClientRect();
  const text = name ? words(name, origin) : null;
  return {
    guessed: !(iconBox && iconBox.width > 0) || !text,
    full: text?.full ?? 60,
    icon:
      iconBox && iconBox.width > 0
        ? centred(relative(iconBox, origin))
        : { x: rect.x + 16, y: rect.y + Math.min(rect.h, 34) / 2, w: 14, h: 14 },
    name: text ? centred(text.box) : { x: rect.x + 60, y: rect.y + Math.min(rect.h, 34) / 2, w: 60, h: 16 },
    fontSize: (name && parseFloat(getComputedStyle(name).fontSize)) || 13,
  };
}

/**
 * Agents shown by Tabs under `root`: panes first (they win), then tabs behind them, then dashboard rows.
 * `origin` is what the boxes are relative to.
 */
export function readTabSources(root: Element, origin: DOMRect): TabSource[] {
  const tabs = root.querySelector(".main-stack__tabs");
  if (!tabs) return [];
  const bounds = tabs.getBoundingClientRect();
  const out: TabSource[] = [];
  const seen = new Set<string>();
  const add = (id: string | undefined, kind: SourceKind, el: Element, within = bounds) => {
    if (!id || seen.has(id) || el.closest(".pane-holder--offscreen")) return;
    const rect = shownBox(el, within, origin);
    if (!rect) return;
    seen.add(id);
    out.push({ id, kind, rect, ...iconAndName(el, rect, origin) });
  };
  // The host itself: the split's `.base-group` carries the same key.
  tabs.querySelectorAll<HTMLElement>('[data-pane-host][data-pane-key^="agent:"]').forEach((el) => {
    add(el.dataset.paneKey?.slice("agent:".length), "pane", el);
  });
  tabs.querySelectorAll<HTMLElement>("[data-agent-tab]").forEach((el) => {
    // A tab scrolled out of its strip is not on screen.
    add(el.dataset.agentTab, "tab", el, el.closest('[role="tablist"]')?.getBoundingClientRect() ?? bounds);
  });
  tabs.querySelectorAll<HTMLElement>("[data-agent-row]").forEach((el) => add(el.dataset.agentRow, "row", el));
  return out;
}

export const escapeId = (id: string) => id.replace(/["\\]/g, "\\$&");

export const findStop = (root: Element, id: string) =>
  root.querySelector<HTMLElement>(`.map-layer .map-stop[data-agent="${escapeId(id)}"]`);

export function readTile(stop: HTMLElement, origin: DOMRect): StandInDest | null {
  const tile = stop.querySelector(".map-stop__tile") ?? stop;
  const r = tile.getBoundingClientRect();
  if (r.width <= 0) return null;
  // Round: a Vibe's chats and agents from elsewhere.
  const round = stop.classList.contains("is-out") || stop.classList.contains("is-chat");
  const name = stop.querySelector<HTMLElement>(".map-stop__nm");
  return {
    ...centred(relative(r, origin)),
    z: r.width / 38,
    radius: round ? 19 : 11,
    need: stop.classList.contains("is-need"),
    ...(name && name.clientWidth > 0 ? { label: name.clientWidth * 1.1 + 8 } : {}),
  };
}

/** The pane beside the map (or the space it leaves while the map goes). */
export function readMapPane(root: Element, origin: DOMRect): StandInDest | null {
  const pane = root.querySelector(".map-layer .map-pane");
  const r = pane?.getBoundingClientRect();
  if (!pane || !r || r.width <= 0) return null;
  const rect = relative(r, origin);
  const at = iconAndName(pane, rect, origin);
  return { ...centred(rect), z: 1, frame: { icon: at.icon, name: at.name } };
}
