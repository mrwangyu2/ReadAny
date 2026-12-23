import { describe, expect, it } from "vitest";
import {
  HORIZONTAL_CENTER_END,
  HORIZONTAL_CENTER_START,
  VERTICAL_CENTER_END,
  VERTICAL_CENTER_START,
  resolvePageTapZone,
} from "./tap-zones";

describe("resolvePageTapZone", () => {
  it("uses left/right page zones and a horizontal center menu zone by default", () => {
    expect(resolvePageTapZone(0.1, 0.1)).toBe("prev");
    expect(resolvePageTapZone(0.9, 0.9)).toBe("next");
    expect(resolvePageTapZone(0.5, 0.1)).toBe("menu");
    expect(resolvePageTapZone(0.5, 0.9)).toBe("menu");
  });

  it("keeps the horizontal center boundaries inclusive", () => {
    expect(resolvePageTapZone(HORIZONTAL_CENTER_START - 0.001, 0.5)).toBe("prev");
    expect(resolvePageTapZone(HORIZONTAL_CENTER_START, 0.5)).toBe("menu");
    expect(resolvePageTapZone(HORIZONTAL_CENTER_END, 0.5)).toBe("menu");
    expect(resolvePageTapZone(HORIZONTAL_CENTER_END + 0.001, 0.5)).toBe("next");
  });

  it("uses top/bottom page zones and a vertical center menu zone when vertical", () => {
    expect(resolvePageTapZone(0.1, 0.1, { vertical: true })).toBe("prev");
    expect(resolvePageTapZone(0.9, 0.2, { vertical: true })).toBe("prev");
    expect(resolvePageTapZone(0.1, 0.9, { vertical: true })).toBe("next");
    expect(resolvePageTapZone(0.9, 0.8, { vertical: true })).toBe("next");
    expect(resolvePageTapZone(0.1, 0.5, { vertical: true })).toBe("menu");
    expect(resolvePageTapZone(0.5, 0.5, { vertical: true })).toBe("menu");
    expect(resolvePageTapZone(0.9, 0.5, { vertical: true })).toBe("menu");
  });

  it("keeps the vertical center boundaries inclusive", () => {
    expect(resolvePageTapZone(0.5, VERTICAL_CENTER_START - 0.001, { vertical: true })).toBe("prev");
    expect(resolvePageTapZone(0.5, VERTICAL_CENTER_START, { vertical: true })).toBe("menu");
    expect(resolvePageTapZone(0.5, VERTICAL_CENTER_END, { vertical: true })).toBe("menu");
    expect(resolvePageTapZone(0.5, VERTICAL_CENTER_END + 0.001, { vertical: true })).toBe("next");
  });

  it("only toggles the menu from the center zone in scroll mode", () => {
    expect(resolvePageTapZone(0.1, 0.5, { scrollMode: true })).toBe("none");
    expect(resolvePageTapZone(0.9, 0.5, { scrollMode: true })).toBe("none");
    expect(resolvePageTapZone(0.5, 0.5, { scrollMode: true })).toBe("menu");

    expect(resolvePageTapZone(0.5, 0.1, { vertical: true, scrollMode: true })).toBe("none");
    expect(resolvePageTapZone(0.5, 0.9, { vertical: true, scrollMode: true })).toBe("none");
    expect(resolvePageTapZone(0.5, 0.5, { vertical: true, scrollMode: true })).toBe("menu");
  });

  it("supports custom horizontal center bounds for the desktop spreads", () => {
    expect(
      resolvePageTapZone(0.3, 0.5, { horizontalCenterStart: 0.33, horizontalCenterEnd: 0.67 }),
    ).toBe("prev");
    expect(
      resolvePageTapZone(0.5, 0.5, { horizontalCenterStart: 0.33, horizontalCenterEnd: 0.67 }),
    ).toBe("menu");
    expect(
      resolvePageTapZone(0.7, 0.5, { horizontalCenterStart: 0.33, horizontalCenterEnd: 0.67 }),
    ).toBe("next");
  });

  it("clamps out-of-range and non-finite coordinates", () => {
    expect(resolvePageTapZone(-1, -1)).toBe("prev");
    expect(resolvePageTapZone(2, 2)).toBe("next");
    expect(resolvePageTapZone(Number.NaN, Number.NaN)).toBe("menu");
    expect(resolvePageTapZone(Number.NaN, 0.1, { vertical: true })).toBe("prev");
  });
});
