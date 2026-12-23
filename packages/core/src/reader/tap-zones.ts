export type PageTapZone = "prev" | "next" | "menu" | "none";

export interface PageTapZoneOptions {
  /** When true, the reader is split vertically (top / center / bottom) instead of horizontally. */
  vertical?: boolean;
  /** In scroll mode there is no page navigation; only the center zone opens the menu. */
  scrollMode?: boolean;
  /** Override the horizontal center zone start (defaults to HORIZONTAL_CENTER_START). */
  horizontalCenterStart?: number;
  /** Override the horizontal center zone end (defaults to HORIZONTAL_CENTER_END). */
  horizontalCenterEnd?: number;
}

export const HORIZONTAL_CENTER_START = 0.375;
export const HORIZONTAL_CENTER_END = 0.625;
export const VERTICAL_CENTER_START = 0.4;
export const VERTICAL_CENTER_END = 0.6;

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

/**
 * Resolve which reader tap action a point belongs to.
 *
 * Default layout: left edge = previous page, right edge = next page, horizontal
 * center = toggle menu. Vertical layout: top edge = previous page, bottom edge
 * = next page, vertical center = toggle menu. In scroll mode outer zones never
 * toggle the menu; only the center zone does.
 */
export function resolvePageTapZone(
  xFraction: number,
  yFraction: number,
  options: PageTapZoneOptions = {},
): PageTapZone {
  const x = clampFraction(xFraction);
  const y = clampFraction(yFraction);

  if (options.vertical) {
    if (y >= VERTICAL_CENTER_START && y <= VERTICAL_CENTER_END) return "menu";
    if (options.scrollMode) return "none";
    return y < VERTICAL_CENTER_START ? "prev" : "next";
  }

  const centerStart = clampFraction(options.horizontalCenterStart ?? HORIZONTAL_CENTER_START);
  const centerEnd = clampFraction(options.horizontalCenterEnd ?? HORIZONTAL_CENTER_END);
  if (x >= centerStart && x <= centerEnd) return "menu";
  if (options.scrollMode) return "none";
  return x < centerStart ? "prev" : "next";
}
