/**
 * After a drop or a close, the splits that were on screen slide and resize to their new places (FLIP), and one that
 * was not fades in. The layout itself changes once; only the split's frame is animated. Its content is held at the
 * final size meanwhile, so a terminal is fitted once and nothing is remounted.
 */

/** The one timing for a split finding its new size: a drop or close here, and the map's pane and camera. */
export const PANE_MOVE = { duration: 500, easing: "cubic-bezier(.32,.72,0,1)" };
const APPEAR = { duration: 450, easing: "cubic-bezier(.2,.8,.2,1)" };
/** Fired on the workspace when the last split has arrived: what is placed by measuring places itself again. */
export const GLIDE_END = "pane-glide-end";

interface Pane {
  /** The tab it shows: a pane is followed by what is in it. */
  key: string;
  group: string;
  el: HTMLElement;
  rect: DOMRect;
}

let armed: Pane[] | null = null;
let running: { animation: Animation; end: () => void }[] = [];

/** Ends every glide now: `cancel` events come late, and the held sizes must be gone before anything is measured. */
function settle(): void {
  for (const r of running) {
    r.animation.cancel();
    r.end();
  }
}

const measure = (root: ParentNode): Pane[] =>
  [...root.querySelectorAll<HTMLElement>(".base-group[data-group]")].map((el) => ({
    key: el.dataset.paneKey ?? "",
    group: el.dataset.group!,
    el,
    rect: el.getBoundingClientRect(),
  }));

const still = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** Call just before a change that may move the splits: remembers where they are. */
export function armGlide(): void {
  if (still() || typeof Element.prototype.animate !== "function") return;
  // Taken before settling, so a second change starts from where the splits are seen to be.
  const panes = measure(document);
  settle();
  armed = panes;
  // The change commits before any timer: one that changed nothing must not move a later, unrelated one.
  setTimeout(() => {
    if (armed === panes) armed = null;
  }, 0);
}

/** Each pane now, with where it was: the same split, else the split that showed the same tab. */
export function matchPanes<T extends { key: string; group: string }>(before: T[], now: T[]): (T | undefined)[] {
  const taken = new Set<T>();
  const take = (p: T | undefined) => {
    if (p) taken.add(p);
    return p;
  };
  const byGroup = now.map((n) => take(before.find((b) => !taken.has(b) && b.group === n.group)));
  return now.map((n, i) => byGroup[i] ?? take(before.find((b) => !taken.has(b) && b.key !== "" && b.key === n.key)));
}

const moved = (a: DOMRect, b: DOMRect) =>
  Math.abs(a.left - b.left) + Math.abs(a.top - b.top) + Math.abs(a.width - b.width) + Math.abs(a.height - b.height) > 2;

/** Call after each commit of the workspace. Does nothing unless a change was just armed. */
export function playGlide(box: HTMLElement | null): void {
  if (!armed || !box) return;
  const before = armed;
  armed = null;
  const now = measure(box);
  const was = matchPanes(before, now);
  now.forEach((pane, i) => {
    if (pane.el.classList.contains("pane-viewport-fullscreen")) return;
    const from = was[i]?.rect;
    const to = pane.rect;
    if (from && !moved(from, to)) return;
    const release = from ? hold(pane.el) : () => undefined;
    const animation = from
      ? pane.el.animate(
          [
            {
              transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)`,
              marginRight: `${to.width - from.width}px`,
              marginBottom: `${to.height - from.height}px`,
            },
            { transform: "none", marginRight: "0px", marginBottom: "0px" },
          ],
          PANE_MOVE,
        )
      : pane.el.animate(
          [
            { opacity: 0, transform: "scale(.94)" },
            { opacity: 1, transform: "none" },
          ],
          APPEAR,
        );
    const entry = {
      animation,
      end: () => {
        if (!running.includes(entry)) return;
        running = running.filter((r) => r !== entry);
        release();
        if (running.length > 0) return;
        box.removeAttribute("data-gliding");
        box.dispatchEvent(new Event(GLIDE_END));
      },
    };
    running.push(entry);
    box.setAttribute("data-gliding", "true");
    animation.addEventListener("finish", entry.end);
    animation.addEventListener("cancel", entry.end);
  });
}

/** Keeps what is inside the split at the size it ends with, while the split's own frame changes. */
function hold(group: HTMLElement): () => void {
  const body = group.querySelector<HTMLElement>(":scope > .base-group__body");
  return body ? holdSize(body) : () => undefined;
}

/** Holds `body`'s children at the size it has now; returns what lets them go. */
export function holdSize(body: HTMLElement): () => void {
  const { width, height } = body.getBoundingClientRect();
  const held = [...body.children].filter((c): c is HTMLElement => c instanceof HTMLElement);
  const before = held.map((c) => ({ width: c.style.width, height: c.style.height, flex: c.style.flex }));
  held.forEach((c) => Object.assign(c.style, { width: `${width}px`, height: `${height}px`, flex: "none" }));
  return () => held.forEach((c, i) => Object.assign(c.style, before[i]));
}
