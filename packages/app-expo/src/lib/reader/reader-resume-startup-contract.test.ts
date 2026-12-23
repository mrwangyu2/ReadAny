import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

function readSource(relativePath: string): string {
  return readFileSync(resolve(repositoryRoot, relativePath), "utf8");
}

describe("mobile cold-start reader resume contract", () => {
  it("loads the resume marker and initial route target during bootstrap", () => {
    const app = readSource("packages/app-expo/src/App.tsx");

    expect(app).toContain("await useLibraryStore.getState().loadBooks()");
    expect(app).toContain("await loadReaderResumeState()");
    expect(app).toContain("resolveReaderResumeTarget(");
    expect(app).toContain("setInitialReaderResumeTarget(resumeTarget)");
    expect(app).toContain("resumeFileExists");
  });

  it("mounts the Reader as the initial route so the library never flashes", () => {
    const navigator = readSource("packages/app-expo/src/navigation/RootNavigator.tsx");

    expect(navigator).toContain("getInitialReaderResumeTarget()");
    expect(navigator).toContain("initialRouteName={initialRouteName}");
    expect(navigator).toMatch(/initialResumeTarget\s*\?\s*"Reader"\s*:\s*"Tabs"/);
    expect(navigator).toContain("initialParams={initialResumeTarget ?? undefined}");
  });

  it("persists the reader location and clears it only when leaving the reader", () => {
    const reader = readSource("packages/app-expo/src/screens/ReaderScreen.tsx");

    expect(reader).toContain("const initialCfi = cfi || book.currentCfi || undefined;");
    expect(reader).toContain("const lastLocation = initialCfi;");
    expect(reader).toContain("saveReaderResumeState({ bookId: bId, progress: prog, cfi });");
    expect(reader).toContain("{ bookId, progress: progressRef.current, cfi: lastCfiRef.current }");
    expect(reader).toContain('navigation.addListener("beforeRemove", () => {');
    expect(reader).toContain("clearReaderResumeState({ immediate: true });");
  });

  it("stores the resume marker in the persistent app store", () => {
    const storage = readSource("packages/app-expo/src/lib/reader/reader-resume.ts");

    expect(storage).toContain('READER_RESUME_STORAGE_KEY = "reader-resume"');
    expect(storage).toContain("loadFromFS");
    expect(storage).toContain("debouncedSave");
    expect(storage).toContain("flushAllWrites");
    expect(storage).toContain("getInitialReaderResumeTarget");
  });
});
