/**
 * What the comment overlay and the bridge say to each other. All rects and points are CSS pixels of the framed
 * page's viewport. The parent treats every reply as untrusted (`comments/pageMessages.ts`).
 */

export interface FrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageElement {
  /** Short human name ("Export data"), never a selector. */
  name: string;
  role?: string;
  selector: string;
  id?: string;
  snippet?: string;
}

export interface PageHit {
  rect: FrameRect;
  element: PageElement;
}

export interface QuoteRef {
  quote: string;
  prefix: string;
  suffix: string;
  occurrence: number;
}

export type PageLocator = { selector: string } | QuoteRef;

export type PageStep = "next" | "prev" | "parent" | "child";

export type PageRequest =
  /** The element at a point; with a size, the smallest one that holds the whole box. */
  | { op: "hit"; x: number; y: number; width?: number; height?: number }
  /** The neighbour of the outlined element; `selector: null` = the whole page. */
  | { op: "step"; selector: string | null; dir: PageStep }
  | { op: "locate"; items: PageLocator[] }
  /** A PNG of the viewport. */
  | { op: "crop" }
  | { op: "scrollBy"; dx: number; dy: number; x: number; y: number }
  /** `part`: the spot inside the element (x and y from its corner) to bring into view instead of the element. */
  | { op: "reveal"; target: PageLocator; part?: FrameRect };

export const MAX_LOCATE_ITEMS = 200;
