import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("fixed-layout continuous pages contract", () => {
  it("renders fixed-layout pages continuously in vertical scroll mode", () => {
    const fixedLayout = readSource("packages/foliate-js/fixed-layout.js");
    const template = readSource("packages/app-expo/assets/reader/reader.template.html");

    expect(fixedLayout).toContain("continuous-scroll");
    expect(fixedLayout).toContain("#buildContinuousLayout");
    expect(fixedLayout).toContain("#updateContinuousWindow");
    expect(fixedLayout).toContain("#onContinuousTouchMove");
    expect(template).toContain("continuous-scroll");
    expect(template).toContain("currentFixedLayoutContinuousPages");
    expect(template).toContain("currentViewMode === 'scroll' && currentFixedLayoutContinuousPages");
  });

  it("exposes the continuous pages setting on mobile", () => {
    const panel = readSource("packages/app-expo/src/screens/reader/ReaderSettingsPanel.tsx");
    const reader = readSource("packages/app-expo/src/screens/ReaderScreen.tsx");
    const types = readSource("packages/core/src/types/book.ts");

    expect(types).toContain("continuousPages");
    expect(panel).toContain('onUpdateSetting("continuousPages"');
    expect(panel).toContain("reader.continuousPages");
    expect(reader).toContain("continuousPages");
  });
});
