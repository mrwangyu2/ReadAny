import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("scroll mode smoothness contract", () => {
  it("keeps scroll inertia enabled in scroll mode even when smooth reading is off", () => {
    const template = readSource("packages/app-expo/assets/reader/reader.template.html");
    const builtReader = readSource("packages/app-expo/assets/reader/reader.html");

    for (const [name, source] of [
      ["template", template],
      ["built reader", builtReader],
    ] as const) {
      expect(source, name).toContain("if (currentSmoothReading || currentViewMode === 'scroll') {");
      expect(source, name).toContain("renderer.setAttribute('scroll-inertia', '');");
      expect(source, name).toContain("syncSmoothReadingAttribute(renderer);");
    }
  });

  it("removes expensive per-touchmove and per-scroll-frame work in foliate paginator", () => {
    const paginator = readSource("packages/foliate-js/paginator.js");
    const touchMove = /#onTouchMove\(e\) \{[\s\S]*?\n {4}\}/.exec(paginator)?.[0] ?? "";
    expect(touchMove).not.toBe("");
    expect(touchMove).not.toContain("getContents?.()");

    expect(paginator).toContain("#preloadAdjacentViews() {");
    expect(paginator).toContain("if (now - this.#preloadCheckAt >= 180)");
    expect(paginator).toContain("this.#preloadCheckAt = now");
    expect(paginator).toContain("container[scrollProp] = next");
    const inertia = /#startScrollInertia\(state\) \{[\s\S]*?\n {4}\}/.exec(paginator)?.[0] ?? "";
    expect(inertia).not.toBe("");
    expect(inertia).toContain("container.scrollHeight - container.clientHeight");
    expect(inertia).not.toContain("const bounds = this.#scrollBounds");
    expect(paginator).toContain("if (!this.scrolled && pv?.element) {");
    expect(paginator).toContain("const startOpts = { passive: true }");
    expect(paginator).toContain("overscroll-behavior: contain;");
  });
});
