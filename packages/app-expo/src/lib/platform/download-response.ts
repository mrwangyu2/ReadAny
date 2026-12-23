/**
 * Pure helpers for the Expo (Android) resumable download implementation.
 * Kept dependency-free so they can be unit tested in Node.
 */
import type { ResumableDownloadResult } from "@readany/core/services";

export function parseRawHttpHeaders(raw: string | null | undefined): Headers {
  const headers = new Headers();
  if (!raw) return headers;
  for (const line of raw.split(/\r?\n/)) {
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) continue;
    const key = line.slice(0, colonIndex).trim();
    const value = line.slice(colonIndex + 1).trim();
    if (!key) continue;
    try {
      headers.append(key, value);
    } catch {
      // Ignore malformed response header lines; headers are advisory here.
    }
  }
  return headers;
}

export function getHeaderIgnoreCase(
  headers: Record<string, string> | undefined | null,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

export interface ContentRangeInfo {
  start: number;
  end: number;
  total?: number;
}

/** Parse `Content-Range: bytes 100-199/500` or `bytes * /500`. */
export function parseContentRange(header: string | undefined | null): ContentRangeInfo | null {
  if (!header) return null;
  const match = /bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)/i.exec(header.trim());
  if (!match) return null;
  const start = match[1] !== undefined ? Number.parseInt(match[1], 10) : 0;
  const end = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  const total = match[3] && match[3] !== "*" ? Number.parseInt(match[3], 10) : undefined;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return {
    start,
    end,
    ...(total !== undefined && Number.isFinite(total) ? { total } : {}),
  };
}

function parseLength(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Normalize expo's progress counters, adding the resume offset when needed. */
export function normalizeExpoProgress(
  totalBytesWritten: number,
  totalBytesExpectedToWrite: number,
  resumeFrom: number,
): { loaded: number; total: number } {
  const written = Number.isFinite(totalBytesWritten) ? totalBytesWritten : 0;
  const expected = Number.isFinite(totalBytesExpectedToWrite) ? totalBytesExpectedToWrite : 0;
  if (resumeFrom <= 0) {
    return { loaded: Math.max(0, written), total: expected > 0 ? expected : 0 };
  }
  // Android native already adds resumeData to both counters; Math.max guards
  // against a platform reporting only the resumed segment.
  const loaded = Math.max(resumeFrom, written);
  const total = expected > 0 ? Math.max(resumeFrom, expected) : 0;
  return { loaded, total };
}

export interface InterpretExpoDownloadParams {
  status: number;
  headers?: Record<string, string>;
  resumeFrom: number;
  fileSize: number;
}

/**
 * Convert an expo-file-system legacy download result into our normalized result.
 *
 * Android's `createDownloadResumable` with resumeData:
 * - sends `Range: bytes=<resumeFrom>-`
 * - opens the output file in append mode
 * - reports absolute progress (native adds resumeData to bytesRead)
 *
 * If the server ignores Range (returns 200), expo appends the full body to the
 * existing part file. We surface status 200 so the core layer detects the
 * corruption, deletes the part, and restarts cleanly.
 */
export function interpretExpoDownloadResult(
  params: InterpretExpoDownloadParams,
): ResumableDownloadResult {
  const { status, headers, resumeFrom, fileSize } = params;
  const contentRange = parseContentRange(getHeaderIgnoreCase(headers, "content-range"));
  const contentLength = parseLength(getHeaderIgnoreCase(headers, "content-length"));

  let totalBytes: number | undefined;
  if (contentRange?.total !== undefined) {
    totalBytes = contentRange.total;
  } else if (contentLength !== undefined) {
    totalBytes = status === 206 && resumeFrom > 0 ? contentLength + resumeFrom : contentLength;
  }

  // A 206 with a mismatched start offset means the server returned a different
  // range than requested; treat it like a 200 so the caller discards the part.
  if (status === 206 && resumeFrom > 0 && contentRange && contentRange.start !== resumeFrom) {
    return {
      status: 200,
      totalBytes,
      bytesWritten: Math.max(0, fileSize - resumeFrom),
      restartedFromZero: false,
    };
  }

  const safeFileSize = Number.isFinite(fileSize) && fileSize > 0 ? Math.floor(fileSize) : 0;
  return {
    status,
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    bytesWritten: Math.max(0, safeFileSize - resumeFrom),
    restartedFromZero: false,
  };
}
