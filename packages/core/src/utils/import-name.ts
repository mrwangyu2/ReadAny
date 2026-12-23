/**
 * Helpers for cleaning book names that passed through temporary WebDAV import
 * files. Import flows download into a cache file named
 * `readany-webdav-{timestamp}-{name}` (mobile) or
 * `readany-webdav-{timestamp}-{index}-{name}` (desktop). Older builds used that
 * temporary basename as the book title when metadata was missing, leaving
 * titles such as `readany-webdav-1796191856766-0-01乱判葫芦案`.
 */
const IMPORT_TEMP_PREFIX = /^readany-webdav-\d+(?:-\d+)?-/i;

/** Strip the temporary WebDAV import prefix from a file name (keeps extension). */
export function stripImportTempFilePrefix(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) return trimmed;
  const stripped = trimmed.replace(IMPORT_TEMP_PREFIX, "").trim();
  return stripped || trimmed;
}

/** Derive a clean book title (without extension) from an imported file name. */
export function deriveBookTitleFromFileName(fileName: string): string {
  const cleaned = stripImportTempFilePrefix(fileName);
  return cleaned.replace(/\.[^./\\]+$/, "").trim() || "Untitled";
}

/** Normalize an existing (possibly legacy) book title. */
export function normalizeImportedBookTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return title;
  const stripped = trimmed.replace(IMPORT_TEMP_PREFIX, "").trim();
  return stripped || trimmed;
}

export function hasImportTempFilePrefix(value: string): boolean {
  return IMPORT_TEMP_PREFIX.test(value.trim());
}
