import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("full-screen content with floating info bars", () => {
  it("defines an opt-in setting with defaults in both settings stores", () => {
    const bookTypes = readSource("packages/core/src/types/book.ts");
    const coreStore = readSource("packages/core/src/stores/settings-store.ts");
    const mobileStore = readSource("packages/app-expo/src/stores/settings-store.ts");

    expect(bookTypes).toMatch(/fullScreenContent\?: boolean/);
    expect(coreStore).toMatch(/fullScreenContent: false/);
    expect(mobileStore).toMatch(/fullScreenContent: false/);
  });

  it("exposes the toggle in mobile reading settings", () => {
    const panel = readSource("packages/app-expo/src/screens/reader/ReaderSettingsPanel.tsx");

    expect(panel).toContain('t("settings.fullScreenContent")');
    expect(panel).toContain('t("settings.fullScreenContentDesc")');
    expect(panel).toContain('onUpdateSetting("fullScreenContent", !fullScreenContent)');
  });

  it("removes reserved top/bottom space and floats the info bars over content", () => {
    const screen = readSource("packages/app-expo/src/screens/ReaderScreen.tsx");
    const styles = readSource("packages/app-expo/src/screens/reader/styles/reader-base-styles.ts");

    expect(screen).toContain("const fullScreenContent = readSettings.fullScreenContent === true");
    expect(screen).toMatch(
      /const readerTopMargin = !showSearch\s*\?\s*fullScreenContent\s*\?\s*0\s*:\s*showTopTitleProgress/,
    );
    expect(screen).toContain("!showSearch && !fullScreenContent && showBottomTimeBattery");
    expect(screen).toContain("{ paddingBottom: fullScreenContent ? 0 : insets.bottom }");
    expect(screen).toContain("marginTop: readerTopMargin");
    expect(screen).toContain("marginBottom: readerBottomInset");

    expect(screen).toContain('pointerEvents="none"');
    expect(screen).toContain("style={[s.topInfoBar, { top: layoutTopInset }]}");
    expect(screen).toContain("left: insets.left + 18");
    expect(screen).toContain("right: insets.right + 18");

    // Info text backgrounds stay fully transparent over the content.
    expect(styles).not.toContain("topInfoBarFloating");
    expect(styles).not.toContain("bottomInfoBarFloating");
    const topInfoBarStyle = /topInfoBar:\s*\{[\s\S]*?\},/.exec(styles)?.[0] ?? "";
    const bottomInfoBarStyle = /bottomInfoBar:\s*\{[\s\S]*?\},/.exec(styles)?.[0] ?? "";
    expect(topInfoBarStyle).not.toBe("");
    expect(bottomInfoBarStyle).not.toBe("");
    expect(topInfoBarStyle).not.toContain("backgroundColor");
    expect(bottomInfoBarStyle).not.toContain("backgroundColor");
  });

  it("provides reader copy in every supported locale", () => {
    const locales = ["en", "es", "fr", "ja", "ko", "zh", "zh-TW"];
    for (const locale of locales) {
      const messages = JSON.parse(
        readSource(`packages/core/src/i18n/locales/${locale}/settings.json`),
      ) as { settings: Record<string, string> };
      expect(messages.settings.fullScreenContent, locale).toBeTruthy();
      expect(messages.settings.fullScreenContentDesc, locale).toBeTruthy();
    }
  });
});
