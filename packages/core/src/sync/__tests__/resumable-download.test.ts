import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RemoteFileMetadata,
  ResumableDownloadOptions,
  ResumableDownloadResult,
} from "../../services/platform";
import { createDownloadController } from "../download-control";
import { MemoryDownloadLogger, setDownloadLogger } from "../download-log";
import {
  DOWNLOAD_PARTS_DIR,
  type DownloadPartPaths,
  type DownloadResumeMeta,
  cleanupExpiredDownloadParts,
  resolveDownloadPartPaths,
  writeDownloadResumeMeta,
} from "../download-parts";
import {
  DownloadCancelledError,
  DownloadPausedError,
  RemoteFileNotFoundError,
  downloadRemoteFileResumable,
  setResumableDownloadsEnabled,
} from "../resumable-download";
import type { ISyncBackend, RemoteFile } from "../sync-backend";

const files = new Map<string, Uint8Array>();
const dirs = new Set<string>();

function resetFs() {
  files.clear();
  dirs.clear();
}

function joinPath(...segments: string[]): string {
  const joined = segments.filter(Boolean).join("/");
  const match = joined.match(/^(file:\/\/)(\/.*)/);
  if (match) return match[1] + match[2].replace(/\/+/g, "/");
  return joined.replace(/\/+/g, "/");
}

const mockAdapter = {
  getAppDataDir: vi.fn(async () => "/appdata"),
  getTempDir: vi.fn(async () => "/tmp"),
  joinPath: vi.fn((...segs: string[]) => joinPath(...segs)),
  ensureDir: vi.fn(async (dir: string) => {
    dirs.add(dir);
  }),
  fileExists: vi.fn(async (path: string) => files.has(path) || dirs.has(path)),
  readFileBytes: vi.fn(async (path: string) => {
    const data = files.get(path);
    if (!data) throw new Error(`ENOENT: ${path}`);
    return data.slice();
  }),
  getFileSize: vi.fn(async (path: string) => {
    const data = files.get(path);
    return data ? data.length : null;
  }),
  writeFileBytes: vi.fn(async (path: string, data: Uint8Array) => {
    files.set(path, new Uint8Array(data));
  }),
  copyFile: vi.fn(async (src: string, dest: string) => {
    const data = files.get(src);
    if (!data) throw new Error(`ENOENT: ${src}`);
    files.set(dest, data.slice());
  }),
  moveFile: vi.fn(async (src: string, dest: string) => {
    const data = files.get(src);
    if (!data) throw new Error(`ENOENT: ${src}`);
    files.set(dest, data.slice());
    files.delete(src);
  }),
  deleteFile: vi.fn(async (path: string) => {
    files.delete(path);
  }),
  listFiles: vi.fn(async (dir: string) =>
    [...files.keys()]
      .filter((path) => path.startsWith(`${dir}/`))
      .map((path) => path.slice(dir.length + 1)),
  ),
  hashFile: vi.fn(async () => "hash"),
  maxBufferedTransferBytes: undefined as number | undefined,
};

vi.mock("../sync-adapter", () => ({
  getSyncAdapter: vi.fn(() => mockAdapter),
}));

const mockSelect = vi.fn();
const mockSetBookSyncStatus = vi.fn();
const mockUpdateBook = vi.fn();
vi.mock("../../db/database", () => ({
  getDB: vi.fn(async () => ({ select: mockSelect })),
  setBookSyncStatus: mockSetBookSyncStatus,
  updateBook: mockUpdateBook,
}));

const { downloadBookFile } = await import("../sync-files");

const REMOTE_PATH = "/readany/data/books/Test Book-book-1/Test Book.epub";

function bytesFromString(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function stringFromBytes(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function readFileText(path: string): string {
  const data = files.get(path);
  if (!data) throw new Error(`expected file to exist: ${path}`);
  return stringFromBytes(data);
}

function writeRaw(path: string, data: Uint8Array) {
  files.set(path, data);
}

function appendRaw(path: string, data: Uint8Array) {
  const existing = files.get(path) ?? new Uint8Array();
  const merged = new Uint8Array(existing.length + data.length);
  merged.set(existing, 0);
  merged.set(data, existing.length);
  files.set(path, merged);
}

interface FakeBackendOptions {
  content: Uint8Array;
  remoteMeta?: RemoteFileMetadata | null;
  statSequence?: Array<RemoteFileMetadata | null | Error>;
  rangeSupported?: boolean;
  handler?: (
    call: { remotePath: string; partPath: string; resumeFrom: number },
    options: ResumableDownloadOptions | undefined,
  ) => Promise<ResumableDownloadResult>;
}

function createResumableBackend(options: FakeBackendOptions) {
  const calls: Array<{ remotePath: string; partPath: string; resumeFrom: number }> = [];
  let statIndex = 0;
  const statResults = options.statSequence;
  const defaultMeta: RemoteFileMetadata | null =
    options.remoteMeta === undefined
      ? { size: options.content.length, etag: "etag-1", lastModified: 1000 }
      : (options.remoteMeta ?? null);

  const backend = {
    type: "webdav" as const,
    testConnection: vi.fn(async () => true),
    ensureDirectories: vi.fn(async () => {}),
    put: vi.fn(async () => {}),
    get: vi.fn(async () => options.content),
    getJSON: vi.fn(async () => null),
    putJSON: vi.fn(async () => {}),
    listDir: vi.fn(async () => [] as RemoteFile[]),
    delete: vi.fn(async () => {}),
    exists: vi.fn(async () => true),
    move: vi.fn(async () => {}),
    getDisplayName: vi.fn(async () => "WebDAV"),
    statFile: vi.fn(async (): Promise<RemoteFileMetadata | null> => {
      if (statResults && statIndex < statResults.length) {
        const next = statResults[statIndex++];
        if (next instanceof Error) throw next;
        return next;
      }
      return defaultMeta;
    }),
    probeRangeSupport: vi.fn(async () => options.rangeSupported ?? true),
    downloadToPathResumable: vi.fn(
      async (
        remotePath: string,
        partPath: string,
        downloadOptions?: ResumableDownloadOptions,
      ): Promise<ResumableDownloadResult> => {
        const resumeFrom = downloadOptions?.resumeFrom ?? 0;
        calls.push({ remotePath, partPath, resumeFrom });
        if (options.handler) {
          return options.handler({ remotePath, partPath, resumeFrom }, downloadOptions);
        }
        const remaining = options.content.slice(resumeFrom);
        appendRaw(partPath, remaining);
        const total = options.content.length;
        downloadOptions?.onProgress?.(total, total);
        return {
          status: resumeFrom > 0 ? 206 : 200,
          totalBytes: total,
          bytesWritten: remaining.length,
        };
      },
    ),
  } satisfies ISyncBackend;

  return { backend, calls };
}

async function seedPart(
  key: string,
  remotePath: string,
  content: Uint8Array,
  preloadedBytes: number,
  metaOverrides: Partial<DownloadResumeMeta> = {},
): Promise<DownloadPartPaths> {
  const paths = await resolveDownloadPartPaths(mockAdapter as never, key, remotePath);
  writeRaw(paths.partPath, content.slice(0, preloadedBytes));
  const meta: DownloadResumeMeta = {
    version: 1,
    backendType: "webdav",
    bookId: key,
    remotePath,
    totalSize: content.length,
    etag: "etag-1",
    lastModified: 1000,
    downloadedBytes: preloadedBytes,
    updatedAt: 1,
    ...metaOverrides,
  };
  await writeDownloadResumeMeta(mockAdapter as never, paths, meta);
  return paths;
}

describe("resumable download", () => {
  let logger: MemoryDownloadLogger;

  beforeEach(() => {
    vi.clearAllMocks();
    resetFs();
    logger = new MemoryDownloadLogger();
    setDownloadLogger(logger);
    mockSelect.mockResolvedValue([{ id: "book-1", title: "Test Book" }]);
  });

  afterEach(() => {
    setDownloadLogger(null);
  });

  it("downloads a new file into a part, validates, moves to final, and cleans metadata", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    const { backend, calls } = createResumableBackend({ content });
    const progress: Array<{ downloaded: number; total: number; bytesPerSecond?: number }> = [];

    const result = await downloadBookFile(backend, "book-1", "books/book-1.epub", (p) =>
      progress.push(p),
    );

    expect(result).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0].resumeFrom).toBe(0);
    expect(readFileText("/appdata/books/book-1.epub")).toBe("0123456789abcdefghij");
    expect([...files.keys()].some((path) => path.includes(DOWNLOAD_PARTS_DIR))).toBe(false);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1]).toMatchObject({
      downloaded: 20,
      total: 20,
      phase: "downloading",
    });
    expect(Number.isFinite(progress[progress.length - 1].bytesPerSecond)).toBe(true);
    expect(mockUpdateBook).toHaveBeenCalledWith("book-1", {
      filePath: "books/book-1.epub",
      syncStatus: "local",
    });
    expect(logger.find("download.finalize")).toHaveLength(1);
  });

  it("resumes from an existing part file when metadata and remote match", async () => {
    const content = bytesFromString("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ");
    const paths = await seedPart("book-1", REMOTE_PATH, content, 10);
    const { backend, calls } = createResumableBackend({ content });
    const progress: Array<{ downloaded: number; total: number; phase?: string }> = [];

    const size = await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { onProgress: (stats) => progress.push(stats), retryBaseDelayMs: 0 },
    );

    expect(size).toBe(content.length);
    expect(calls).toHaveLength(1);
    expect(calls[0].resumeFrom).toBe(10);
    expect(backend.probeRangeSupport).toHaveBeenCalled();
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
    expect(files.has(paths.partPath)).toBe(false);
    expect(files.has(paths.metaPath)).toBe(false);
    expect(progress.some((p) => p.phase === "resuming")).toBe(true);
    expect(logger.find("download.decision")[0].fields).toMatchObject({
      mode: "resume",
      resumeFrom: 10,
      reason: "meta-valid",
    });
    expect(logger.find("download.probe")[0].fields.rangeSupported).toBe(true);
  });

  it("retries after a network failure and resumes from the persisted byte offset", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    const { backend, calls } = createResumableBackend({
      content,
      handler: async ({ partPath, resumeFrom }, downloadOptions) => {
        if (callsForBackend(backend) === 1) {
          appendRaw(partPath, content.slice(0, 7));
          downloadOptions?.onProgress?.(7, content.length);
          throw new Error("network error: connection reset");
        }
        const remaining = content.slice(resumeFrom);
        appendRaw(partPath, remaining);
        downloadOptions?.onProgress?.(content.length, content.length);
        return {
          status: resumeFrom > 0 ? 206 : 200,
          totalBytes: content.length,
          bytesWritten: remaining.length,
        };
      },
    });
    function callsForBackend(_b: unknown) {
      return calls.length;
    }

    const size = await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(size).toBe(content.length);
    expect(calls.map((c) => c.resumeFrom)).toEqual([0, 7]);
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
    expect(logger.find("download.retry")).toHaveLength(1);
  });

  it("restarts from zero when the remote ETag changed", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    await seedPart("book-1", REMOTE_PATH, content, 5, { etag: "old-etag" });
    const { backend, calls } = createResumableBackend({
      content,
      remoteMeta: { size: content.length, etag: "new-etag", lastModified: 1000 },
    });

    await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].resumeFrom).toBe(0);
    expect(backend.probeRangeSupport).not.toHaveBeenCalled();
    expect(logger.find("download.decision")[0].fields.reason).toBe("etag-changed");
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
  });

  it("falls back to a full download when the server does not support Range", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    await seedPart("book-1", REMOTE_PATH, content, 5);
    const { backend, calls } = createResumableBackend({ content, rangeSupported: false });

    await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(calls[0].resumeFrom).toBe(0);
    expect(logger.find("download.decision")[0].fields).toMatchObject({
      mode: "full",
      reason: "range-unsupported",
    });
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
  });

  it("detects HTTP 200 on a resumed request (append corruption) and redownloads from zero", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    await seedPart("book-1", REMOTE_PATH, content, 5);
    const { backend, calls } = createResumableBackend({
      content,
      handler: async ({ partPath, resumeFrom }, downloadOptions) => {
        if (resumeFrom > 0) {
          // Simulate Android expo appending the full 200 response to the part.
          appendRaw(partPath, content);
          return {
            status: 200,
            totalBytes: content.length,
            bytesWritten: content.length,
            restartedFromZero: false,
          };
        }
        appendRaw(partPath, content);
        downloadOptions?.onProgress?.(content.length, content.length);
        return { status: 200, totalBytes: content.length, bytesWritten: content.length };
      },
    });

    await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(calls.map((c) => c.resumeFrom)).toEqual([5, 0]);
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
    expect(
      logger
        .find("download.fallback")
        .some((entry) => entry.fields.reason === "server-ignored-range-200"),
    ).toBe(true);
  });

  it("accepts HTTP 200 when the platform restarted from zero itself (Windows/Rust)", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    await seedPart("book-1", REMOTE_PATH, content, 5);
    const { backend, calls } = createResumableBackend({
      content,
      handler: async ({ partPath }) => {
        files.set(partPath, content.slice());
        return {
          status: 200,
          totalBytes: content.length,
          bytesWritten: content.length,
          restartedFromZero: true,
        };
      },
    });

    await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(calls).toHaveLength(1);
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
  });

  it("finalizes without re-downloading when 416 arrives and the part is already complete", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    await seedPart("book-1", REMOTE_PATH, content, content.length);
    const { backend, calls } = createResumableBackend({
      content,
      handler: async () => ({ status: 416, totalBytes: content.length, bytesWritten: 0 }),
    });

    await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].resumeFrom).toBe(content.length);
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
  });

  it("restarts from zero when 416 arrives and the part is incomplete", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    await seedPart("book-1", REMOTE_PATH, content, 5);
    const { backend, calls } = createResumableBackend({
      content,
      handler: async ({ partPath, resumeFrom }, downloadOptions) => {
        if (resumeFrom > 0) {
          return { status: 416, totalBytes: content.length, bytesWritten: 0 };
        }
        files.set(partPath, content.slice());
        downloadOptions?.onProgress?.(content.length, content.length);
        return { status: 200, totalBytes: content.length, bytesWritten: content.length };
      },
    });

    await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(calls.map((c) => c.resumeFrom)).toEqual([5, 0]);
    expect(
      logger.find("download.fallback").some((entry) => entry.fields.reason === "range-416-restart"),
    ).toBe(true);
  });

  it("preserves an existing part when the metadata check fails transiently", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    const paths = await seedPart("book-1", REMOTE_PATH, content, 5);
    const { backend, calls } = createResumableBackend({
      content,
      statSequence: [new Error("network error: PROPFIND failed")],
    });

    await expect(
      downloadRemoteFileResumable(backend, REMOTE_PATH, "/appdata/books/book-1.epub", "book-1", {
        retryBaseDelayMs: 0,
      }),
    ).rejects.toThrow(/Failed to verify remote metadata/);

    expect(calls).toHaveLength(0);
    expect(files.has(paths.partPath)).toBe(true);
    expect(files.has(paths.metaPath)).toBe(true);
    expect(files.has("/appdata/books/book-1.epub")).toBe(false);
  });

  it("cleans part/meta and throws a not-found error when statFile returns null", async () => {
    const content = bytesFromString("0123456789");
    const paths = await seedPart("book-1", REMOTE_PATH, content, 4);
    const { backend } = createResumableBackend({ content, remoteMeta: null });

    await expect(
      downloadRemoteFileResumable(backend, REMOTE_PATH, "/appdata/books/book-1.epub", "book-1"),
    ).rejects.toBeInstanceOf(RemoteFileNotFoundError);

    expect(files.has(paths.partPath)).toBe(false);
    expect(files.has(paths.metaPath)).toBe(false);
    expect(logger.find("download.cleanup").length).toBeGreaterThan(0);
  });

  it("recovers from corrupt metadata JSON by restarting from zero", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    const paths = await seedPart("book-1", REMOTE_PATH, content, 5);
    files.set(paths.metaPath, bytesFromString("{not-json"));
    const { backend, calls } = createResumableBackend({ content });

    await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(calls[0].resumeFrom).toBe(0);
    expect(logger.find("download.decision")[0].fields.reason).toBe("meta-missing");
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
  });

  it("restarts when the remote file changes during the download", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    const firstMeta = { size: content.length, etag: "etag-1", lastModified: 1000 };
    const secondMeta = { size: content.length, etag: "etag-2", lastModified: 2000 };
    const statSequence: Array<RemoteFileMetadata | null> = [
      firstMeta,
      secondMeta,
      secondMeta,
      secondMeta,
    ];
    const { backend, calls } = createResumableBackend({
      content,
      statSequence,
      handler: async ({ partPath }, downloadOptions) => {
        files.set(partPath, content.slice());
        downloadOptions?.onProgress?.(content.length, content.length);
        return { status: 200, totalBytes: content.length, bytesWritten: content.length };
      },
    });

    await downloadRemoteFileResumable(
      backend,
      REMOTE_PATH,
      "/appdata/books/book-1.epub",
      "book-1",
      { retryBaseDelayMs: 0 },
    );

    expect(calls.map((c) => c.resumeFrom)).toEqual([0, 0]);
    expect(
      logger.find("download.fallback").some((entry) => entry.fields.reason === "etag-changed"),
    ).toBe(true);
    expect(readFileText("/appdata/books/book-1.epub")).toBe(stringFromBytes(content));
  });

  it("downloadBookFile returns not-found through the resumable path", async () => {
    mockSelect.mockResolvedValue([{ id: "book-1", title: "Test Book" }]);
    const content = new Uint8Array();
    const { backend } = createResumableBackend({ content, remoteMeta: null });

    const result = await downloadBookFile(backend, "book-1", "books/book-1.epub");

    expect(result).toBe("not-found");
    expect(mockSetBookSyncStatus).toHaveBeenCalledWith("book-1", "remote");
  });

  it("falls back to the legacy download path when resumable downloads are disabled", async () => {
    const content = bytesFromString("0123456789");
    const { backend } = createResumableBackend({ content });
    setResumableDownloadsEnabled(false);
    try {
      const result = await downloadBookFile(backend, "book-1", "books/book-1.epub");
      expect(result).toBe("ok");
      expect(backend.downloadToPathResumable).not.toHaveBeenCalled();
      expect(backend.get).toHaveBeenCalled();
      expect(readFileText("/appdata/books/book-1.epub")).toBe("0123456789");
    } finally {
      setResumableDownloadsEnabled(true);
    }
  });

  it("downloadBookFile returns paused and keeps the part when the platform pauses", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    let calls = 0;
    const { backend } = createResumableBackend({
      content,
      handler: async ({ partPath }, downloadOptions) => {
        calls += 1;
        appendRaw(partPath, content.slice(0, 6));
        downloadOptions?.onProgress?.(6, content.length);
        throw new Error("Download paused: app backgrounded or network unavailable");
      },
    });

    const result = await downloadBookFile(backend, "book-1", "books/book-1.epub");

    expect(result).toBe("paused");
    expect(calls).toBe(1);
    expect(mockSetBookSyncStatus).toHaveBeenCalledWith("book-1", "remote");
    expect([...files.keys()].some((path) => path.endsWith(".part"))).toBe(true);
    expect([...files.keys()].some((path) => path.endsWith(".part.json"))).toBe(true);
    expect(files.has("/appdata/books/book-1.epub")).toBe(false);
    expect(logger.find("download.pause")).toHaveLength(1);
  });

  it("cleans expired part/meta files and keeps fresh ones", async () => {
    const content = bytesFromString("0123456789");
    const stalePaths = await seedPart("book-stale", REMOTE_PATH, content, 4, {
      updatedAt: 1,
    });
    const freshPaths = await seedPart("book-fresh", REMOTE_PATH, content, 4, {
      updatedAt: 10_000,
    });

    const removed = await cleanupExpiredDownloadParts(mockAdapter as never, 1000, 10_000);

    expect(removed).toBe(1);
    expect(files.has(stalePaths.partPath)).toBe(false);
    expect(files.has(stalePaths.metaPath)).toBe(false);
    expect(files.has(freshPaths.partPath)).toBe(true);
    expect(files.has(freshPaths.metaPath)).toBe(true);
  });

  it("manual pause keeps the part file and rejects with DownloadPausedError", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    const controller = createDownloadController();
    const { backend } = createResumableBackend({
      content,
      handler: async ({ partPath }, downloadOptions) => {
        appendRaw(partPath, content.slice(0, 8));
        downloadOptions?.onProgress?.(8, content.length);
        controller.pause();
        return { status: 200, totalBytes: content.length, bytesWritten: 8 };
      },
    });

    await expect(
      downloadRemoteFileResumable(backend, REMOTE_PATH, "/appdata/books/book-1.epub", "book-1", {
        retryBaseDelayMs: 0,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(DownloadPausedError);

    expect([...files.keys()].some((path) => path.endsWith(".part"))).toBe(true);
    expect([...files.keys()].some((path) => path.endsWith(".part.json"))).toBe(true);
    expect(files.has("/appdata/books/book-1.epub")).toBe(false);
    expect(logger.find("download.pause")).toHaveLength(1);
  });

  it("manual cancel removes the part/meta and returns cancelled from downloadBookFile", async () => {
    const content = bytesFromString("0123456789abcdefghij");
    const controller = createDownloadController();
    const { backend } = createResumableBackend({
      content,
      handler: async ({ partPath }, downloadOptions) => {
        appendRaw(partPath, content.slice(0, 8));
        downloadOptions?.onProgress?.(8, content.length);
        controller.cancel();
        return { status: 200, totalBytes: content.length, bytesWritten: 8 };
      },
    });

    const result = await downloadBookFile(backend, "book-1", "books/book-1.epub", undefined, {
      signal: controller.signal,
    });

    expect(result).toBe("cancelled");
    expect(files.has("/appdata/books/book-1.epub")).toBe(false);
    expect([...files.keys()].some((path) => path.includes(DOWNLOAD_PARTS_DIR))).toBe(false);
    expect(logger.find("download.cancel")).toHaveLength(1);
  });

  it("rejects immediately when the signal is already cancelled", async () => {
    const content = bytesFromString("0123456789");
    const controller = createDownloadController();
    controller.cancel();
    const { backend, calls } = createResumableBackend({ content });

    await expect(
      downloadRemoteFileResumable(backend, REMOTE_PATH, "/appdata/books/book-1.epub", "book-1", {
        retryBaseDelayMs: 0,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(DownloadCancelledError);
    expect(calls).toHaveLength(0);
  });
});
