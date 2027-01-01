/** The opacity the styles (`mapTree.css`) give a part of the map, for animations that drive `style.opacity`. */

type Styled = HTMLElement | SVGElement;

/**
 * What the styles give a part at rest (a finished one is dimmed), and how far a fade under way had it.
 * The element is left without a transition or an opacity of its own, ready to be driven.
 */
export function restingOpacity(el: Styled): { was: number | null; rest: number } {
  const was = el.style.opacity ? Number(el.style.opacity) : null;
  el.style.transition = "none";
  el.style.opacity = "";
  const rest = getComputedStyle(el).opacity;
  return { was, rest: rest ? Number(rest) : 1 };
}

// Asked for on every frame of a flight, and a style read is not free.
const resting = new WeakMap<Element, { classes: string | null; rest: number }>();

/** The resting opacity, leaving the element as it was: a fade ends on it, so nothing jumps when the style takes over. */
export function ownOpacity(el: Styled): number {
  const classes = el.getAttribute("class");
  const known = resting.get(el);
  if (known && known.classes === classes) return known.rest;
  const { opacity, transition } = el.style;
  const { rest } = restingOpacity(el);
  el.style.opacity = opacity;
  // Read once more before the transition returns, or it would animate the opacity being put back.
  void getComputedStyle(el).opacity;
  el.style.transition = transition;
  resting.set(el, { classes, rest });
  return rest;
}
