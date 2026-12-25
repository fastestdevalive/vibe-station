/** Small DOM helpers of the bridge. All styling stays CSP-safe (no style markup). */
/** What is reported in place of a password field's value. */
export const HIDDEN_VALUE = "[hidden]";

export function isPassword(el: Element): boolean {
  return el instanceof HTMLInputElement && el.type === "password";
}

/** CSSOM property writes are allowed under a strict `style-src`; markup `style` attributes are not. */
export function setStyles(el: Element, styles: Record<string, string>): void {
  const style = (el as HTMLElement).style;
  for (const [name, value] of Object.entries(styles)) style.setProperty(name, value);
}

type Box = { x: number; y: number; width: number; height: number };

/** Whether `rect` (viewport coordinates) shows inside the viewport and every scroll container around `el`. */
export function isRectVisible(el: Element | null, rect: Box): boolean {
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
