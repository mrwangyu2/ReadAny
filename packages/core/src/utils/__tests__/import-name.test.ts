import { describe, expect, it } from "vitest";
import {
  deriveBookTitleFromFileName,
  hasImportTempFilePrefix,
  normalizeImportedBookTitle,
  stripImportTempFilePrefix,
} from "../import-name";

describe("import-name cleanup", () => {
  it("strips mobile and desktop WebDAV temp import prefixes", () => {
    expect(stripImportTempFilePrefix("readany-webdav-1796191856766-0-01乱判葫芦案.pdf")).toBe(
      "01乱判葫芦案.pdf",
    );
    expect(stripImportTempFilePrefix("readany-webdav-1798009544166-半小时漫画.epub")).toBe(
      "半小时漫画.epub",
    );
  });

  it("derives the original file name as title", () => {
    expect(deriveBookTitleFromFileName("readany-webdav-1796192176445-11尤三姐.pdf")).toBe(
      "11尤三姐",
    );
    expect(deriveBookTitleFromFileName("readany-webdav-1798009544166-12-11尤三姐.pdf")).toBe(
      "11尤三姐",
    );
    expect(deriveBookTitleFromFileName("普通书名.epub")).toBe("普通书名");
  });

  it("leaves clean names untouched and handles empty input", () => {
    expect(normalizeImportedBookTitle("红楼梦")).toBe("红楼梦");
    expect(stripImportTempFilePrefix("readany-webdav-123-")).toBe("readany-webdav-123-");
    expect(deriveBookTitleFromFileName("")).toBe("Untitled");
    expect(hasImportTempFilePrefix("readany-webdav-123-书.pdf")).toBe(true);
    expect(hasImportTempFilePrefix("书.pdf")).toBe(false);
  });
});
