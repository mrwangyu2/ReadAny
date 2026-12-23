import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("vertical tap page turn option", () => {
  it("defines an opt-in setting with defaults in both settings stores", () => {
    const bookTypes = readSource("packages/core/src/types/book.ts");
    const coreStore = readSource("packages/core/src/stores/settings-store.ts");
    const mobileStore = readSource("packages/app-expo/src/stores/settings-store.ts");

    expect(bookTypes).toMatch(/verticalTapPageTurn\?: boolean/);
    expect(coreStore).toMatch(/verticalTapPageTurn: false/);
    expect(mobileStore).toMatch(/verticalTapPageTurn: false/);
  });

  it("exposes the toggle in mobile and desktop reading settings", () => {
    const mobilePanel = readSource("packages/app-expo/src/screens/reader/ReaderSettingsPanel.tsx");
    const desktopPanel = readSource("packages/app/src/components/settings/ReadSettings.tsx");

    expect(mobilePanel).toMatch(/t\("settings\.verticalTapPageTurn"/);
    expect(mobilePanel).toMatch(/t\("settings\.verticalTapPageTurnDesc"/);
    expect(mobilePanel).toMatch(/onUpdateSetting\("verticalTapPageTurn",\s*!verticalTapPageTurn\)/);
    expect(desktopPanel).toMatch(/t\("settings\.verticalTapPageTurn"\)/);
    expect(desktopPanel).toMatch(/updateReadSettings\(\{\s*verticalTapPageTurn: checked\s*\}\)/);
    expect(desktopPanel).toMatch(/readSettings\.verticalTapPageTurn === true/);
  });

  it("carries the setting into every mobile reader settings payload", () => {
    const bridge = readSource("packages/app-expo/src/hooks/use-reader-bridge.ts");
    const readerScreen = readSource("packages/app-expo/src/screens/ReaderScreen.tsx");

    expect(bridge.match(/verticalTapPageTurn\?: boolean/g)).toHaveLength(2);
    expect(
      readerScreen.match(/verticalTapPageTurn: settings\.verticalTapPageTurn === true/g),
    ).toHaveLength(1);
    expect(
      readerScreen.match(/verticalTapPageTurn: readSettings\.verticalTapPageTurn === true/g),
    ).toHaveLength(1);
  });

  it("routes mobile taps through the shared resolver in the template and built reader", () => {
    const template = readSource("packages/app-expo/assets/reader/reader.template.html");
    const builtReader = readSource("packages/app-expo/assets/reader/reader.html");
    const buildScript = readSource("packages/app-expo/scripts/build-reader.js");

    for (const [name, source] of [
      ["template", template],
      ["built reader", builtReader],
    ] as const) {
      expect(source, name).toContain("let currentVerticalTapPageTurn = false");
      expect(source, name).toContain(
        "currentVerticalTapPageTurn = settings.verticalTapPageTurn === true",
      );
      expect(source, name).toContain("globalThis.ReadAnyTapZones.resolvePageTapZone(");
      expect(source, name).toContain("vertical: currentVerticalTapPageTurn");
      expect(source, name).toContain("scrollMode: currentViewMode === 'scroll'");
      expect(source, name).toContain("if (tapZone === 'menu')");
      expect(source, name).toContain("if (tapZone === 'none') return");
      expect(source, name).toContain(
        "goPrevByMode(undefined, currentVerticalTapPageTurn ? 'tap:top' : 'tap:left')",
      );
      expect(source, name).toContain(
        "goNextByMode(undefined, currentVerticalTapPageTurn ? 'tap:bottom' : 'tap:right')",
      );
    }

    expect(buildScript).toContain("resolvePageTapZone");
    expect(buildScript).toContain("globalThis.ReadAnyTapZones = { resolvePageTapZone }");
  });

  it("uses the shared resolver for desktop clicks and forwards vertical coordinates", () => {
    const readerView = readSource("packages/app/src/components/reader/ReaderView.tsx");
    const foliateViewer = readSource("packages/app/src/components/reader/FoliateViewer.tsx");

    expect(readerView).toContain('import { resolvePageTapZone } from "@readany/core/reader";');
    expect(readerView).toContain("resolvePageTapZone(fraction, yFraction, {");
    expect(readerView).toContain("vertical: verticalTapPageTurn");
    expect(readerView).toContain("horizontalCenterStart: leftNavEnd");
    expect(readerView).toContain("horizontalCenterEnd: rightNavStart");
    expect(readerView).toContain("viewSettings.verticalTapPageTurn === true");
    expect(foliateViewer).toContain("yFraction");
    expect(foliateViewer).toContain('typeof yFraction === "number" ? { yFraction }');
  });

  it("provides reader copy in every supported locale", () => {
    const locales = ["en", "es", "fr", "ja", "ko", "zh", "zh-TW"];
    for (const locale of locales) {
      const file = `packages/core/src/i18n/locales/${locale}/settings.json`;
      expect(existsSync(resolve(repositoryRoot, file)), locale).toBe(true);
      const messages = JSON.parse(readSource(file)) as {
        settings: Record<string, string>;
      };
      expect(messages.settings.verticalTapPageTurn, locale).toBeTruthy();
      expect(messages.settings.verticalTapPageTurnDesc, locale).toBeTruthy();
    }
  });
});
