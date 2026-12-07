export const EXCLUSIVE_PANEL_MAX_WIDTH = 1360;

export const TABLET_COMPACT_MAX_WIDTH = 1080;

export const MOBILE_DRAWER_MAX_WIDTH = 980;

export const NARROW_MOBILE_MAX_WIDTH = 680;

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
