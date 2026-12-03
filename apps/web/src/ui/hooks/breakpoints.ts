/**
 * Single-source responsive layout breakpoints shared by TypeScript layout logic
 * and `apps/web/src/ui/styles/responsive.css` (`@media (max-width: ...px)`).
 */

/** <= 1360px: mutually exclusive left/right panels, compact topbar and oscilloscope dock. */
export const EXCLUSIVE_PANEL_MAX_WIDTH = 1360;

/** <= 1080px: compact playback speed selector in topbar. */
export const TABLET_COMPACT_MAX_WIDTH = 1080;

/** <= 980px: mobile drawer panels, single-column self-test/sweep modals. */
export const MOBILE_DRAWER_MAX_WIDTH = 980;

/** <= 680px: narrow mobile toolbar and single-column oscilloscope dock. */
export const NARROW_MOBILE_MAX_WIDTH = 680;

/** Ordered descending list of all CSS `@media (max-width: ...px)` breakpoints. */
export const RESPONSIVE_MAX_WIDTH_BREAKPOINTS = [
  EXCLUSIVE_PANEL_MAX_WIDTH,
  TABLET_COMPACT_MAX_WIDTH,
  MOBILE_DRAWER_MAX_WIDTH,
  NARROW_MOBILE_MAX_WIDTH,
] as const;

export function isMobileDrawerWidth(width: number): boolean {
  return width <= MOBILE_DRAWER_MAX_WIDTH;
}

export function isExclusivePanelWidth(width: number): boolean {
  return width <= EXCLUSIVE_PANEL_MAX_WIDTH && width > MOBILE_DRAWER_MAX_WIDTH;
}
