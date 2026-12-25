/** A frame that is not displayed (offscreen pane holder, hidden tab) must not take agent commands. */
export const isShown = (el: HTMLElement | null): boolean =>
  // Parked panes are `visibility: hidden`; `checkVisibilityCSS` is the older browsers' name for the option.
  el?.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true } as CheckVisibilityOptions) ?? el != null;
