import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("fixed-layout pages per screen contract", () => {
  it("stacks multiple fixed-layout pages vertically according to screen size", () => {
    const fixedLayout = readSource("packages/foliate-js/fixed-layout.js");
    const template = readSource("packages/app-expo/assets/reader/reader.template.html");

    expect(fixedLayout).toContain("stack-pages");
    expect(fixedLayout).toContain("#getStackPagesPerScreen");
    expect(fixedLayout).toContain("#renderStack");
    expect(fixedLayout).toContain("flexDirection = \"column\"");
    expect(template).toContain("fixedLayoutPagesPerScreen");
    expect(template).toContain("stack-pages");
  });

  it("exposes the pages-per-screen reading setting on mobile", () => {
    const panel = readSource("packages/app-expo/src/screens/reader/ReaderSettingsPanel.tsx");
    const reader = readSource("packages/app-expo/src/screens/ReaderScreen.tsx");
    const types = readSource("packages/core/src/types/book.ts");

    expect(types).toContain("fixedLayoutPagesPerScreen");
    expect(panel).toContain('onUpdateSetting("fixedLayoutPagesPerScreen", option)');
    expect(panel).toContain("reader.pagesPerScreen");
    expect(reader).toContain("fixedLayoutPagesPerScreen");
    expect(reader).toContain("isFixedLayoutBook");
  });
});
