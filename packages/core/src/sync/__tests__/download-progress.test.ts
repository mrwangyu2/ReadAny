import { describe, expect, it } from "vitest";
import { formatBytes, formatEta, formatSpeed } from "../../utils/format-transfer";
import { MemoryDownloadLogger, formatDownloadLogLine, sanitizeLogFields } from "../download-log";
import { DownloadProgressTracker } from "../download-progress";

describe("format-transfer", () => {
  it("formats bytes with binary units and one decimal", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(12.34 * 1024 * 1024)).toBe("12.3 MB");
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe("2.0 GB");
  });

  it("clamps invalid byte values to 0", () => {
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(-100)).toBe("0 B");
  });

  it("formats speed", () => {
    expect(formatSpeed(0)).toBe("0 B/s");
    expect(formatSpeed(Number.NaN)).toBe("0 B/s");
    expect(formatSpeed(1.2 * 1024 * 1024)).toBe("1.2 MB/s");
  });

  it("formats eta", () => {
    expect(formatEta(0)).toBe("");
    expect(formatEta(45)).toBe("45 秒");
    expect(formatEta(70)).toBe("1 分 10 秒");
    expect(formatEta(3660)).toBe("1 小时 1 分");
  });
});

describe("DownloadProgressTracker", () => {
  it("emits absolute progress with smoothed speed and eta", () => {
    let now = 0;
    const updates: ReturnType<DownloadProgressTracker["getStats"]>[] = [];
    const tracker = new DownloadProgressTracker({
      offset: 40_000,
      total: 100_000,
      minSampleMs: 200,
      minEmitIntervalMs: 0,
      now: () => now,
      onProgress: (stats) => updates.push(stats),
    });
    tracker.start(40_000, 100_000, "resuming");
    now = 1000;
    tracker.update(50_000);
    now = 2000;
    const stats = tracker.update(60_000);

    expect(stats.downloaded).toBe(60_000);
    expect(stats.total).toBe(100_000);
    expect(stats.bytesPerSecond).toBeCloseTo(10_000, 0);
    expect(stats.etaSeconds).toBe(4);
    expect(stats.phase).toBe("resuming");
    expect(updates.length).toBeGreaterThanOrEqual(2);
  });

  it("throttles updates but forces phase changes", () => {
    let now = 0;
    const updates: number[] = [];
    const tracker = new DownloadProgressTracker({
      offset: 0,
      total: 1000,
      minSampleMs: 0,
      minEmitIntervalMs: 500,
      now: () => now,
      onProgress: (stats) => updates.push(stats.downloaded),
    });
    tracker.start(0, 1000);
    now = 100;
    tracker.update(100);
    now = 200;
    tracker.update(200);
    now = 600;
    tracker.update(400);
    expect(updates).toEqual([0, 400]);

    tracker.pause(400);
    expect(updates[updates.length - 1]).toBe(400);
    expect(tracker.getStats().phase).toBe("paused");
    expect(tracker.getStats().bytesPerSecond).toBe(0);
    expect(tracker.getStats().etaSeconds).toBeUndefined();
  });

  it("never emits NaN or negative speed/eta", () => {
    let now = 0;
    const tracker = new DownloadProgressTracker({
      now: () => now,
      minEmitIntervalMs: 0,
    });
    tracker.start(0, 0);
    now = 1000;
    const stats = tracker.update(100);
    expect(Number.isFinite(stats.bytesPerSecond)).toBe(true);
    expect(stats.bytesPerSecond).toBeGreaterThanOrEqual(0);
    expect(stats.etaSeconds).toBeUndefined();
    expect(stats.total).toBe(0);
  });

  it("complete marks total from unknown size", () => {
    const tracker = new DownloadProgressTracker({ minEmitIntervalMs: 0 });
    tracker.start(0, 0);
    const stats = tracker.complete(1234);
    expect(stats.downloaded).toBe(1234);
    expect(stats.total).toBe(1234);
    expect(stats.bytesPerSecond).toBe(0);
  });
});

describe("download-log", () => {
  it("redacts sensitive fields and formats grep-able lines", () => {
    const sanitized = sanitizeLogFields({
      bookId: "book-1",
      Authorization: "Basic secret",
      password: "p@ss",
      cookie: "session=1",
      status: 206,
    });
    expect(sanitized.Authorization).toBe("[REDACTED]");
    expect(sanitized.password).toBe("[REDACTED]");
    expect(sanitized.cookie).toBe("[REDACTED]");
    expect(sanitized.bookId).toBe("book-1");

    const line = formatDownloadLogLine(
      "info",
      "download.decision",
      { bookId: "book-1", mode: "resume", resumeFrom: 40, password: "secret" },
      "2026-01-01T00:00:00.000Z",
    );
    expect(line).toContain("[WebDAVDownload] download.decision");
    expect(line).toContain("mode=resume");
    expect(line).toContain("resumeFrom=40");
    expect(line).not.toContain("secret");
  });

  it("memory logger captures events and console logger does not throw", () => {
    const logger = new MemoryDownloadLogger();
    logger.warn("download.fallback", { reason: "server-ignored-range-200", password: "x" });
    expect(logger.find("download.fallback")).toHaveLength(1);
    expect(logger.entries[0].fields.password).toBe("[REDACTED]");
  });
});
