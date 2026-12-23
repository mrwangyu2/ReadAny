import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("reader center long-press menu contract", () => {
  it("opens the menu from a long press in the center zone instead of a short tap", () => {
    const template = readSource("packages/app-expo/assets/reader/reader.template.html");
    const builtReader = readSource("packages/app-expo/assets/reader/reader.html");

    for (const [name, source] of [
      ["template", template],
      ["built reader", builtReader],
    ] as const) {
      expect(source, name).toContain("const CENTER_MENU_LONG_PRESS_MS = 500;");
      expect(source, name).toContain(
        "const startsInMenuZone = resolveTapZoneAt(touch.clientX, touch.clientY) === 'menu';",
      );
      expect(source, name).toContain("centerMenuTimer = setTimeout(() => {");
      expect(source, name).toContain("activeState.longPressHandled = true;");
      expect(source, name).toContain("postToRN('tap', { source: 'center-longpress' });");
      expect(source, name).toContain("if (state && state.longPressHandled) {");
      expect(source, name).toContain("clearCenterMenuTimer();");

      // Short tap in the center must no longer toggle the menu.
      const shortTapMenu = /if \(tapZone === 'menu'\) \{[\s\S]*?\n\s*return;\s*\}/.exec(source);
      expect(shortTapMenu, name).not.toBeNull();
      expect(shortTapMenu?.[0], name).not.toContain("postToRN");
    }
  });
});
