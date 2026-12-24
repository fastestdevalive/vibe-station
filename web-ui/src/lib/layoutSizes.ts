/**
 * Shared layout sizes whose CSS twins are variables declared once on `.app-shell` (`styles/workspace.css`):
 * `--pane-row-h` = PANE_ROW_H, `--tools-toggle-size` = TOOLS_TOGGLE_SIZE, `--tools-rail-col-w` = TOOLS_RAIL_COL_W. `styles/anchorCss.test.ts` fails if
 * a pair drifts. Inline styles use the CSS vars/strings below; only arithmetic needs the numbers.
 */
export const PANE_ROW_H = 35;
export const TOOLS_TOGGLE_SIZE = 28;
export const TOOLS_RAIL_COL_W = 36;
/** The sidebar's always-visible left rail. The expanded column is this plus the stored panel width. */
export const SIDEBAR_RAIL_W = 52;

/** Docked list (Files list, VCS commit's changed files) sizes in px: default, bounds, persisted per context. */
export const FILES_LEFT_PANE_DEFAULT_WIDTH = 372;
export const FILES_LEFT_PANE_MIN_WIDTH = 160;
export const FILES_LEFT_PANE_MAX_WIDTH = 600;
/** Desktop floor: the open list's header reserves the actions chip (156px - 36px rail + 4px = 124px), and next to it
 *  must fit "Files | Changes vs HEAD" and the fullscreen button (~232px), or they truncate. Stored narrower widths are
 *  raised to this. Phones have no chip: they keep 160. `anchorCss.test.ts` ties this to the chip tokens. */
export const FILES_LEFT_PANE_MIN_WIDTH_DESKTOP = 360;
export const FILES_LEFT_PANE_DEFAULT_HEIGHT = 240;
export const FILES_LEFT_PANE_MIN_HEIGHT = 100;
export const FILES_LEFT_PANE_MAX_HEIGHT = 600;

/** VCS commit dock defaults. Min stays
 *  FILES_LEFT_PANE_MIN_WIDTH_DESKTOP so the header still clears the actions chip. */
export const VCS_LIST_DEFAULT_WIDTH = 372;
export const VCS_LIST_DEFAULT_HEIGHT = 240;

/** Width of the side-by-side list pane; `DockedListLayout` is the only writer of the var (the fallback is the default size). */
export const LIST_PANE_W = `var(--list-pane-w, ${FILES_LEFT_PANE_DEFAULT_WIDTH}px)`;
/** Height of the stacked list pane. */
export const LIST_PANE_H = `var(--list-pane-h, ${FILES_LEFT_PANE_DEFAULT_HEIGHT}px)`;
