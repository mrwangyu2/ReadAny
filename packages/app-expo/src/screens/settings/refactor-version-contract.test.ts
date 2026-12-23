import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("refactor version contract", () => {
  it("keeps an independent refactor version alongside the app version", () => {
    const versionFile = readSource("packages/core/src/version.ts");
    const coreIndex = readSource("packages/core/src/index.ts");
    const corePackage = readSource("packages/core/package.json");
    const bump = readSource("scripts/bump-version.js");

    expect(versionFile).toMatch(/export const REFACTOR_VERSION = "\d+\.\d+\.\d+";/);
    expect(coreIndex).toContain('export { REFACTOR_VERSION } from "./version";');
    expect(corePackage).toContain('"./version": "./src/version.ts"');
    expect(bump).toContain("--refactor");
    expect(bump).toContain("REFACTOR_VERSION_FILE");
  });

  it("displays and copies both versions on mobile and desktop", () => {
    const mobileAbout = readSource("packages/app-expo/src/screens/settings/AboutScreen.tsx");
    const mobileProfile = readSource("packages/app-expo/src/screens/ProfileScreen.tsx");
    const mobileFeedback = readSource("packages/app-expo/src/screens/settings/FeedbackScreen.tsx");
    const desktopAbout = readSource("packages/app/src/components/settings/AboutSettings.tsx");
    const desktopFeedback = readSource("packages/app/src/components/settings/FeedbackSettings.tsx");
    const versionInfo = readSource("packages/core/src/utils/webview-info.ts");

    expect(mobileAbout).toContain("REFACTOR_VERSION");
    expect(mobileAbout).toContain("buildVersionInfo(version, webviewLabel, REFACTOR_VERSION)");
    expect(mobileAbout).toContain('t("about.refactorVersion"');
    expect(mobileProfile).toContain("REFACTOR_VERSION");
    expect(mobileProfile).toContain('t("profile.refactorVersion"');
    expect(mobileFeedback).toContain("REFACTOR_VERSION");
    expect(desktopAbout).toContain("REFACTOR_VERSION");
    expect(desktopAbout).toContain("buildVersionInfo(appVersion, webviewLabel, REFACTOR_VERSION)");
    expect(desktopAbout).toContain('t("settings.refactorVersion")');
    expect(desktopFeedback).toContain("REFACTOR_VERSION");
    expect(versionInfo).toContain('refactorVersion ? `Refactor ${refactorVersion}` : ""');
  });

  it("provides refactor version labels in every supported locale", () => {
    const locales = ["en", "es", "fr", "ja", "ko", "zh", "zh-TW"];
    for (const locale of locales) {
      const settings = JSON.parse(
        readSource(`packages/core/src/i18n/locales/${locale}/settings.json`),
      ) as { settings: Record<string, string> };
      const profile = JSON.parse(
        readSource(`packages/core/src/i18n/locales/${locale}/profile.json`),
      ) as {
        profile: Record<string, string>;
        about: Record<string, string>;
      };
      expect(settings.settings.refactorVersion, locale).toBeTruthy();
      expect(profile.profile.refactorVersion, locale).toContain("{{version}}");
      expect(profile.about.refactorVersion, locale).toContain("{{version}}");
    }
  });
});
