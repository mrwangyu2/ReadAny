import { describe, expect, it } from "vitest";
import {
  getHeaderIgnoreCase,
  interpretExpoDownloadResult,
  normalizeExpoProgress,
  parseContentRange,
  parseRawHttpHeaders,
} from "./download-response";

describe("parseRawHttpHeaders", () => {
  it("parses raw XHR header blocks including multiple headers case-insensitively", () => {
    const headers = parseRawHttpHeaders(
      "Content-Length: 60\r\nContent-Range: bytes 40-99/100\r\nX-Test: a:b:c\r\nMalformedLine\r\n",
    );
    expect(headers.get("content-length")).toBe("60");
    expect(headers.get("content-range")).toBe("bytes 40-99/100");
    expect(headers.get("x-test")).toBe("a:b:c");
  });

  it("returns empty headers for missing input", () => {
    expect(parseRawHttpHeaders(null).get("any")).toBeNull();
    expect(parseRawHttpHeaders("").get("any")).toBeNull();
  });
});

describe("getHeaderIgnoreCase", () => {
  it("finds headers regardless of case", () => {
    expect(getHeaderIgnoreCase({ "Content-Length": "10" }, "content-length")).toBe("10");
    expect(getHeaderIgnoreCase(undefined, "content-length")).toBeUndefined();
  });
});

describe("parseContentRange", () => {
  it("parses normal and wildcard ranges", () => {
    expect(parseContentRange("bytes 40-99/100")).toEqual({ start: 40, end: 99, total: 100 });
    expect(parseContentRange("bytes */100")).toEqual({ start: 0, end: 0, total: 100 });
    expect(parseContentRange("bytes 0-9/*")).toEqual({ start: 0, end: 9 });
    expect(parseContentRange("invalid")).toBeNull();
    expect(parseContentRange(undefined)).toBeNull();
  });
});

describe("normalizeExpoProgress", () => {
  it("passes through absolute counters and guards against relative offsets", () => {
    expect(normalizeExpoProgress(60, 100, 0)).toEqual({ loaded: 60, total: 100 });
    expect(normalizeExpoProgress(80, 100, 40)).toEqual({ loaded: 80, total: 100 });
    expect(normalizeExpoProgress(20, 60, 40)).toEqual({ loaded: 40, total: 60 });
    expect(normalizeExpoProgress(Number.NaN, -1, 0)).toEqual({ loaded: 0, total: 0 });
  });
});

describe("interpretExpoDownloadResult", () => {
  it("handles a successful 206 resume", () => {
    const result = interpretExpoDownloadResult({
      status: 206,
      headers: {
        "Content-Range": "bytes 40-99/100",
        "Content-Length": "60",
      },
      resumeFrom: 40,
      fileSize: 100,
    });
    expect(result).toEqual({
      status: 206,
      totalBytes: 100,
      bytesWritten: 60,
      restartedFromZero: false,
    });
  });

  it("computes total from content-length when content-range is missing", () => {
    const result = interpretExpoDownloadResult({
      status: 206,
      headers: { "content-length": "60" },
      resumeFrom: 40,
      fileSize: 100,
    });
    expect(result.totalBytes).toBe(100);
  });

  it("surfaces HTTP 200 for resumed requests so the caller discards the appended part", () => {
    const result = interpretExpoDownloadResult({
      status: 200,
      headers: { "Content-Length": "100" },
      resumeFrom: 40,
      fileSize: 140,
    });
    expect(result.status).toBe(200);
    expect(result.restartedFromZero).toBe(false);
    expect(result.totalBytes).toBe(100);
    expect(result.bytesWritten).toBe(100);
  });

  it("treats a 206 with a mismatched range start as a 200 restart", () => {
    const result = interpretExpoDownloadResult({
      status: 206,
      headers: { "Content-Range": "bytes 0-59/100" },
      resumeFrom: 40,
      fileSize: 100,
    });
    expect(result.status).toBe(200);
  });

  it("handles 416 and unknown total", () => {
    const result = interpretExpoDownloadResult({
      status: 416,
      headers: { "Content-Range": "bytes */100" },
      resumeFrom: 100,
      fileSize: 100,
    });
    expect(result).toEqual({
      status: 416,
      totalBytes: 100,
      bytesWritten: 0,
      restartedFromZero: false,
    });

    const unknown = interpretExpoDownloadResult({
      status: 200,
      headers: {},
      resumeFrom: 0,
      fileSize: 50,
    });
    expect(unknown.totalBytes).toBeUndefined();
    expect(unknown.bytesWritten).toBe(50);
  });
});
